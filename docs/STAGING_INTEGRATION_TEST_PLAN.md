# CAMPUS — Staging & Offline Integration Test Plan

This test plan strictly separates **offline tests** (run locally against mocked HTTP/crypto boundaries and SQL migration contracts) from **live Supabase staging integration tests** (requiring an isolated `<STAGING_REF>` PostgreSQL 17 instance, Auth users, Storage buckets, and Edge Functions).

> **Safety Rule:** Every live command targets ONLY `<STAGING_REF>` via `scripts/staging-guard.mjs` and never falls back to production `ggjdhqokzdidmucvxrgz`.

---

## Part A — Offline Test Suite (No Network / No Live DB Required)

Run with:
```powershell
npx tsc -b; npm run build
$testFiles = Get-ChildItem -Path "src","supabase\tests" -Recurse -Filter "*.test.ts" | ForEach-Object { $_.FullName }
npx tsx --test @testFiles
```

Covers cleanly offline:
- **Staging Guard Tests** (`supabase/tests/staging_guard.test.ts`):
  - Blocks production ref `ggjdhqokzdidmucvxrgz` unconditionally.
  - Blocks missing explicit staging ref, mismatched `supabase/.temp/project-ref`, production Supabase URLs, and live Razorpay keys (`rzp_live_*`).
  - Enforces `--confirm <STAGING_REF>` match.
- **SQL Security & Overload Contracts** (`supabase/tests/phase7_security_audit.test.ts`, `supabase/tests/phase6_payment_functions.test.ts`):
  - Verifies zero ambiguous `apply_to_opportunity` / `add_application_private_note` overloads in `0121`.
  - Verifies confirmed-email invite checks (`0117`), `is_valid_event_cover_url` in `save_club_event` (`0119`), ticket eligibility checks, `service_claim_refund_processing`, refund/dispute webhooks, and entitlement triggers (`0122`).
  - Tests `RazorpayProviderAdapter` HMAC-SHA256 checkout/webhook verification, `payment-checkout` 401/403/409/503 branches, and `payment-webhook` signature rejection & idempotency.
- **Client Logic & UI Contracts** (`src/lib/organizations.test.ts`, `src/lib/events.hybrid.test.ts`, `src/lib/careers.test.ts`, `src/lib/monetization.test.ts`).

---

## Part B — Live Staging Integration Test Matrix (Real PostgreSQL 17 + Edge Functions)

Automated entrypoint:
```powershell
node scripts/staging-integration-verify.mjs --project-ref <STAGING_REF> --confirm <STAGING_REF>
```

### 1. RLS Isolation Tests
- **Verify:**
  - `anon` and `authenticated` users get 0 rows / permission denied reading `public.payment_webhook_events`.
  - Non-members of `Org A` cannot read `organization_members`, `organization_invitations`, `organization_verification_requests`, `opportunity_applications`, `opportunity_application_notes`, `financial_ledger_entries`, or `payment_orders` belonging to `Org A`.
  - Any direct `INSERT`/`UPDATE`/`DELETE` via PostgREST on `organizations`, `organization_members`, `opportunities`, `event_ticket_orders`, `payment_orders`, or `financial_ledger_entries` fails (`42501`).
  - Direct authenticated `rpc('service_verify_checkout_payment')`, `rpc('service_claim_refund_processing')`, `rpc('service_process_payment_webhook')`, and `rpc('service_finalize_refund')` fail with permission denied (`authenticated` must not hold `EXECUTE`).

### 2. Organization Membership & Verification
- **Verify:**
  - `create_organization` creates an `'unverified'` workspace and inserts caller as `'owner'`.
  - Last active `'owner'` cannot be demoted (`set_org_member_role`) or removed (`remove_org_member`).
  - Email-based invite (`invite_org_member` with `p_invited_email`) can ONLY be claimed by an `auth.users` account whose `email_confirmed_at IS NOT NULL`.
  - Self-approval blocker: staff user who created/submitted or belongs to `Org A` receives `42501` calling `approve_org_verification`, `reject_org_verification`, or `mark_org_verification_under_review`.
  - Document path traversal (`../`) or non-org folder in `submit_org_verification` rejects cleanly (`validate_org_doc_references`).

### 3. Events & Ticket Reservations
- **Verify:**
  - Unverified org receives `42501` calling `create_event(..., p_publish => true)`, while `p_publish => false` draft succeeds.
  - Paid event (`is_paid_event = true`) rejects direct free `register_event(event_id, 'registered')`.
  - `reserve_event_ticket_order`:
    - Blocks students from a different college on `reg_eligibility = 'college'`.
    - Blocks non-members on `reg_eligibility = 'community'`.
    - Enforces `max_per_user`, tier `quantity_total`, and overall `events.capacity` under concurrent parallel reservations (`Promise.all` for last remaining ticket -> 1 succeeds, 1 rejects cleanly without overselling).
    - Expired 15-minute unpaid holds are released cleanly by `release_expired_ticket_reservations`.

### 4. Careers & ATS
- **Verify:**
  - Calling `apply_to_opportunity` with both 9 arguments (no `p_placement_share_consent`) and 10 arguments resolves unambiguously via PostgREST without `PGRST203`.
  - Calling `add_application_private_note` with both 2 arguments and 3 arguments resolves unambiguously without `PGRST203`.
  - Org member with `reviewer` role reads ONLY applications assigned to them (`opportunity_application_assignments`), while `interviewer` reads ONLY assigned `opportunity_interviews` and cannot view other panelists' feedback or private notes.
  - `career-resumes` Storage object owned by `Student A` cannot be downloaded by `Student B` or an outsider org.

### 5. Placement-Cell Consent
- **Verify:**
  - `placement_cell` verified organization cannot read an application via `list_placement_consented_applications` or `can_placement_cell_view_application` when `placement_share_consent = false`.
  - Setting `placement_share_consent = true` for a same-college student grants scoped access to that college's verified `placement_cell` org only (cross-college placement cells stay blocked).

### 6. Subscription Entitlements
- **Verify:**
  - On `'free'` plan (`max_active_jobs = 5`, `max_active_events = 5`, `max_team_members = 10`):
    - Publishing the 6th active job via `upsert_org_opportunity` or `set_opportunity_status` raises `42501` (`Active job posting limit (5 on Campus Free) reached`), while saving a 6th `'draft'` succeeds.
    - Activating a paid plan subscription via verified `payment-checkout` raises the limit to the plan's tier cleanly.

### 7. Payment Webhook Idempotency
- **Verify:**
  - Unsigned or invalid `x-razorpay-signature` returns `401` and logs a `'failed'` row in `payment_webhook_events` without mutating order status.
  - Replaying the exact signed `payment.captured` payload with identical `x-razorpay-event-id` returns `duplicate_webhook_event` / `already_finalized` on the 2nd delivery — issuing tickets, invoice, and ledger `'charge'` entry **exactly once**.
  - Sending an out-of-order `payment.failed` after `payment.captured` records `ignored_out_of_order` and preserves `status = 'captured'`.
  - Sending signed `refund.processed` and `payment.dispute.created` / `payment.dispute.won` updates `payment_refunds`, upserts `payment_disputes`, and inserts immutable `'refund_reversal'` / `'dispute_hold'` / `'dispute_release'` ledger entries.

### 8. Refund Concurrency
- **Verify:**
  - Two concurrent `POST payment-checkout` (`action: 'issue_refund'`) requests from `staff_finance` on the same `payment_refunds.id`:
    - First call claims `service_claim_refund_processing` (`requested` -> `processing`) and invokes Razorpay Test `/refund`.
    - Second concurrent call receives HTTP `409` from `service_claim_refund_processing` and never triggers a duplicate Razorpay API call.

### 9. Ledger Integrity
- **Verify:**
  - Attempting SQL `UPDATE` or `DELETE` on `financial_ledger_entries`, `organization_verification_history`, or `opportunity_application_history` raises immutable exception (`42501`).
  - Commission math in `_record_order_settlement` matches `calculateCommissionSplit` integer paise math to 0 paise drift.

### 10. QR Ticket Validation
- **Verify:**
  - After paid checkout (or free ticket tier claim), `list_my_event_tickets` returns `ticket_code` and `qr_token`.
  - Student / non-manager calling `check_in_event_ticket` receives `42501`.
  - Organizer calling `check_in_event_ticket` marks ticket `checked_in` and `event_rsvps.attendance_status = 'attended'`.
  - Scanning the same `qr_token` or `ticket_code` a second time raises `23505` (already checked in); scanning a `'refunded'` ticket raises `22023`.
