# CAMPUS — Staging Environment Setup & Deployment Guide

This guide establishes a **strictly isolated non-production Supabase staging environment** to verify Passes 1–7 (`0116`–`0122`, `payment-checkout`, `payment-webhook`, ATS, Ticketing, and Organization Verification) before any production rollout.

> **HARD PRODUCTION GUARDRAIL:**  
> The CAMPUS **production** Supabase project reference is **`ggjdhqokzdidmucvxrgz`**.  
> **NEVER** run staging tests, migration experiments, or Razorpay test keys against `ggjdhqokzdidmucvxrgz`.  
> Every staging deployment command below must be preceded by `node scripts/staging-guard.mjs`.

---

## 1. Create a Separate Supabase Staging Project

1. Sign in to the Supabase Dashboard (`https://supabase.com/dashboard`).
2. Click **New Project** inside your organization and name it clearly, e.g. **`campus-staging`** (separate from production `CAMPUS`).
3. Choose the same PostgreSQL major version (`17.x`) and nearest region.
4. Generate and save a strong database password in your password manager (never store it in git).
5. Once provisioned, open **Project Settings -> General** and copy the 20-character **Reference ID** (`<STAGING_REF>`).
6. Open **Project Settings -> API** and note:
   - **Project URL:** `https://<STAGING_REF>.supabase.co`
   - **`anon` public key** (for `.env.staging` only)
   - **`service_role` key** (for server/CI verification shells only — **NEVER** add `VITE_` prefix or commit).

---

## 2. Isolate Local Environment Files

Never overwrite `.env` (which stays reserved cleanly) and never commit real staging credentials:

```powershell
Copy-Item .env.staging.example .env.staging
```

Fill in `.env.staging` (already gitignored in `.gitignore`):
- `CAMPUS_PRODUCTION_PROJECT_REF=ggjdhqokzdidmucvxrgz`
- `CAMPUS_STAGING_PROJECT_REF=<STAGING_REF>`
- `VITE_SUPABASE_URL=https://<STAGING_REF>.supabase.co`
- `VITE_SUPABASE_ANON_KEY=<STAGING_ANON_KEY>`

---

## 3. Authenticate Supabase CLI & Link Staging Only

1. Authenticate CLI in your terminal:
   ```powershell
   supabase login
   ```
   *(Or for temporary CI shells, set `$env:SUPABASE_ACCESS_TOKEN` without logging or committing it.)*
2. List your projects and verify `<STAGING_REF>` exists cleanly:
   ```powershell
   supabase projects list
   ```
3. **Relink this repository to staging** (replacing the local CLI pointer currently on `ggjdhqokzdidmucvxrgz`):
   ```powershell
   supabase link --project-ref <STAGING_REF>
   ```
4. **Verify isolation immediately using the Staging Safety Guard:**
   ```powershell
   node scripts/staging-guard.mjs --project-ref <STAGING_REF> --mode confirm --confirm <STAGING_REF>
   ```
   If `supabase/.temp/project-ref` or `.env.staging` still references `ggjdhqokzdidmucvxrgz`, the guard **aborts with exit code 2**.

---

## 4. Create a Recoverable Staging Baseline

If your staging project starts fresh, apply migrations `0001`–`0115` first so the core tables (`profiles`, `colleges`, `clubs`, `events`, `posts`, `ad_campaigns`, `staff_accounts`, `notifications`, `calls`) match production prior to `0116`.

> **Important Legacy Migration Note:** Two older files in `supabase/migrations/` share prefix `0100`: `0100_chats_unified_search.sql` and `0100_cursor_pagination_and_indexes.sql`. Prefer explicit ordered `psql` / SQL-file application or check `supabase migration list` cleanly rather than blind `supabase db push` if `0100` conflicts.

Take a baseline schema/data backup in staging before applying `0116`–`0122`:

```powershell
supabase db dump --project-ref <STAGING_REF> -f staging_pre_0116_backup.sql
```
*(Keep dumps outside git or delete after verification.)*

---

## 5. Apply Migrations `0116`–`0122` in Exact Order (Staging Only)

Run the guard first, then apply in order (`0116` -> `0122`) against `<STAGING_REF>`:

```powershell
node scripts/staging-guard.mjs --project-ref <STAGING_REF> --mode confirm --confirm <STAGING_REF>
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$migrations = @(
  "supabase/migrations/0116_organizations_foundation.sql",
  "supabase/migrations/0117_organization_memberships.sql",
  "supabase/migrations/0118_organization_verification.sql",
  "supabase/migrations/0119_hybrid_events_and_orgs.sql",
  "supabase/migrations/0120_campus_careers_system.sql",
  "supabase/migrations/0121_advanced_recruitment_ats.sql",
  "supabase/migrations/0122_monetization_and_payments.sql"
)
# Execute each file against your staging DB connection string ($env:STAGING_DB_URL) via psql or Supabase Dashboard SQL Editor for <STAGING_REF>:
foreach ($file in $migrations) {
  psql $env:STAGING_DB_URL -v ON_ERROR_STOP=1 -f $file
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
```

Reload PostgREST schema cache on staging after applying all seven migrations:
```sql
notify pgrst, 'reload schema';
```

---

## 6. Razorpay Test-Mode Sandbox Setup (Server Secrets Only)

**NEVER activate live mode for staging and NEVER put secret keys in `VITE_*` or committed files.**

1. Log in to **Razorpay Dashboard** and switch the header toggle to **Test Mode** (keys MUST begin with `rzp_test_`).
2. Under **Account & Settings -> API Keys**, generate **Test API Keys**:
   - `RAZORPAY_KEY_ID` (`rzp_test_...`)
   - `RAZORPAY_KEY_SECRET` (secret — copy once)
3. Under **Account & Settings -> Webhooks**, add a Test Webhook pointing to your **staging** Edge Function URL:
   - **URL:** `https://<STAGING_REF>.supabase.co/functions/v1/payment-webhook`
   - **Secret:** strong random string -> save as `RAZORPAY_WEBHOOK_SECRET`
   - **Active Events:**
     - `payment.captured`
     - `order.paid`
     - `payment.failed`
     - `refund.processed`
     - `refund.failed`
     - `payment.dispute.created`
     - `payment.dispute.won`
     - `payment.dispute.lost`
4. Push secrets **to staging Edge Functions only** after confirming `<STAGING_REF>`:
   ```powershell
   node scripts/staging-guard.mjs --project-ref <STAGING_REF> --check-sandbox-keys --mode confirm --confirm <STAGING_REF>
   if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

   supabase secrets set --project-ref <STAGING_REF> `
     RAZORPAY_KEY_ID="<RAZORPAY_TEST_KEY_ID>" `
     RAZORPAY_KEY_SECRET="<RAZORPAY_TEST_KEY_SECRET>" `
     RAZORPAY_WEBHOOK_SECRET="<RAZORPAY_TEST_WEBHOOK_SECRET>"
   ```

---

## 7. Deploy Payment Edge Functions to Staging

```powershell
node scripts/staging-guard.mjs --project-ref <STAGING_REF> --mode confirm --confirm <STAGING_REF>
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# payment-checkout requires an authenticated caller JWT verified inside handler.ts (keep default JWT verify)
supabase functions deploy payment-checkout --project-ref <STAGING_REF>

# payment-webhook authenticates Razorpay raw-body HMAC-SHA256 signatures (MUST use --no-verify-jwt)
supabase functions deploy payment-webhook --project-ref <STAGING_REF> --no-verify-jwt
```

---

## 8. Run Staging Integration Verification

1. Provision 3–4 disposable test accounts on `<STAGING_REF>` (`org_owner`, `student`, `outsider`, and `staff_finance` with `finance.*` ops in `staff_accounts`).
2. Add `CAMPUS_STAGING_TEST_USERS_JSON` to your ignored `.env.staging` (or shell env).
3. Run the staging verification suite:
   ```powershell
   node scripts/staging-integration-verify.mjs --project-ref <STAGING_REF> --confirm <STAGING_REF>
   ```
4. Execute the full matrix checklist in [STAGING_INTEGRATION_TEST_PLAN.md](file:///c:/CAMPUS/docs/STAGING_INTEGRATION_TEST_PLAN.md).

---

## 9. Resetting Staging Test Data Safely

To clean up staging test records created by integration suites without dropping schema:

```sql
-- Run ONLY in <STAGING_REF> SQL Editor (NEVER in production!)
begin;
delete from public.event_tickets where event_id in (
  select id from public.events where title like 'Staging %'
);
delete from public.events where title like 'Staging %';
delete from public.opportunities where title like 'Staging %';
delete from public.organizations where slug like 'stg-test-%';
commit;
```

Restore from baseline cleanly anytime using:
```powershell
psql $env:STAGING_DB_URL -v ON_ERROR_STOP=1 -f staging_pre_0116_backup.sql
```
