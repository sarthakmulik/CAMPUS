# CAMPUS — Production Rollback Plan

**Objective:** Rapidly neutralize regressions or security incidents during/after controlled pilot launch without destructive database resets or data loss.

---

## 1. Instant Feature-Level Kill Switches (Zero Schema Risk)

| Failure Scenario | Immediate Rollback Switch | Effect |
| :--- | :--- | :--- |
| **Unexpected payment/Razorpay UI or Edge activity** | 1. Ensure `PAYMENTS_ENABLED=false` (or unset) on Edge Function secrets (`supabase secrets set PAYMENTS_ENABLED=false --project-ref ggjdhqokzdidmucvxrgz`).<br>2. Ensure `VITE_PAYMENTS_ENABLED` is unset/`false` in frontend env and redeploy web bundle. | All checkout, verification, refund, paid promotion, and paid ticket charges fail closed (`503 payments_disabled`) cleanly. |
| **Marketplace photo upload / decoder / Storage issues** | Set `VITE_MARKETPLACE_MEDIA_ENABLED=false` and redeploy frontend web/OTA bundle. | Marketplace immediately falls back to safe text-only offline listings while keeping existing verified photos readable. |
| **Unconfigured / Emergency Origin Lock for `marketplace_media_config`** | Run via `service_role` SQL Editor:<br>`UPDATE public.marketplace_media_config SET allowed_supabase_origin = NULL, allowed_imagekit_endpoint = NULL WHERE id = 1;` | Instantly fails closed `parse_marketplace_media_ref`, `create_listing` image attachments, and `init_supabase_upload` without dropping data or breaking non-Marketplace tables. |
| **Hybrid Media (ImageKit / B2) delivery or upload anomaly** | Ensure `VITE_HYBRID_MEDIA_ENABLED=false` in `.env.production` / build env and redeploy frontend. | Routes non-Marketplace new uploads safely back to legacy Supabase buckets while existing signed URLs remain served via `get-media-url`. |

---

## 2. Application & Edge Function Rollback

1. **Frontend (Cloudflare Worker `campus`):**
   - Revert via Cloudflare Workers Dashboard → Deployments → **Rollback** to the last known good deployment (`wrangler rollback`), or redeploy from previous Git release commit (`f573f52`).
2. **Android App:**
   - Do **not** push broken OTA bundles. If an OTA JS bundle causes a regression, publish a rollback OTA pointing to the previous verified web bundle commit, keeping `minNativeVersionCode` unchanged (`48` / `v1.0.48`).
3. **Edge Functions:**
   - Re-deploy `get-media-url` from commit `f573f52` or temporarily disable `marketplace-media-verify` (`VERIFY_DISABLED` / remove `marketplace_media_config` origins as above).

---

## 3. Database Migration `0123` Safety & Rollback Posture

- **NEVER run `DROP TABLE` or `supabase db reset`** on production (`marketplace_media_assets` and `marketplace_backfill_audit` preserve verified state and audit logs).
- **NEVER revert migrations `0116`–`0122`**, which back live organization, verification, event, career, ATS, and monetization schemas.
- If `0123` triggers an unexpected RLS issue on `storage.objects` or `marketplace_listings`:
  1. Immediately pause Marketplace uploads via `VITE_MARKETPLACE_MEDIA_ENABLED=false` and `allowed_supabase_origin = NULL`.
  2. Inspect exact SQLSTATE/policy failure in Postgres Logs before applying any forward-only fix migration (`0124_*.sql`).
  3. Do **not** blindly restore legacy `0121` `career_resumes_select_authorized` if it reintroduces `42P17` mutual recursion, and do **not** drop `is_verified_marketplace_storage_key` Storage protections without keeping `marketplace_media_assets` isolated.

---

## 4. Incident Recovery Verification

After any rollback:
1. Verify `Auth`, `Feed`, `Chats`, `Communities`, `Events` (free RSVP), and `Marketplace` (read + offline deal notice) load with zero `5xx` or `42P17` errors.
2. Inspect `public.marketplace_orphan_cleanup_queue` for unresolved orphans and execute `process_orphan_cleanup` only after diagnosing the root cause.
