# CAMPUS — PASS 6: Monetization, Payments, Employer Plans & Event Ticketing

## 1. Architecture Overview

Pass 6 builds a shared, provider-independent monetization layer in `supabase/migrations/0122_monetization_and_payments.sql`, Supabase Edge Functions (`payment-checkout`, `payment-webhook`), `src/lib/monetization.ts`, Org Studio (`OrgBillingPanel`, `OrgCareersPanel`), Events (`EventDetail`, `Events`, `EventTicketsPanel`), `BrandStudio`, and `StaffConsole` (`StaffFinanceTab`), without duplicating `organizations`, `events`, `opportunities`, `ad_brands`, or `ad_campaigns`.

All existing free CAMPUS capabilities (student signup/discovery, Campus Free org tier, free events + waitlists, and free job postings) remain operational with zero paywalls.

---

## 2. Database Schema & Migrations (`0122_monetization_and_payments.sql`)

### Tables Added
- `public.monetization_commission_rules`: Centrally configured integer basis-point commission & fee rules (`subscription`, `job_promotion`, `event_ticket`, `ad_campaign`).
- `public.subscription_plans`: Centrally configured org plans (`free`, `starter_org`, `growth_employer`, `campus_pro`) with monthly/annual pricing (paise) and quota entitlements.
- `public.payment_orders`: Provider-agnostic order intents with server-computed amounts (`bigint` paise, currency `'INR'`), provider order/payment references, expiry (`expires_at`), and status lifecycle (`created | pending | authorized | captured | failed | expired | cancelled | refunded | partially_refunded`).
- `public.payment_transactions`: Append-only record of every checkout verification and webhook event transition.
- `public.payment_webhook_events`: Unique `(provider, event_id)` deduplication table rejecting duplicate/stale webhook processing cleanly.
- `public.financial_ledger_entries`: Immutable double-entry-style ledger (`charge`, `refund_reversal`, `dispute_hold`, `dispute_release`, `settlement_payout`) protected by `prevent_financial_ledger_mutation()`.
- `public.organization_subscriptions` & `public.billing_invoices`: Org subscription lifecycle (`trialing`, `active`, `past_due`, `cancelled`, `expired`), 7-day grace window, itemized invoices.
- `public.opportunity_promotions`: Promoted Careers placements (`featured`, `sponsored`, `priority`) with 7/14/30-day durations, impressions/clicks counters, and staff moderation gating.
- `public.event_ticket_types`, `public.event_ticket_orders`, `public.event_tickets`: Ticket tiers, atomic inventory holds, unique `TKT-...` codes + `qr_token`, check-in timestamps, refund status.
- `public.payment_refunds` & `public.payment_disputes`: Full/partial refund workflow, failure retries, and dispute tracking.

### Tables Evolved Additively
- `public.events`: Added `is_paid_event`, `ticketing_currency`. Preserved free `register_event(p_event, p_status)` while blocking unpaid direct registration when `is_paid_event = true`.
- `public.ad_campaigns`: Added `organization_id`, `billing_mode`, `payment_status`, `budget_minor`, `spent_minor`, `currency`, `payment_order_id`.

---

## 3. Payment Provider Adapter & Webhook Security

- **Adapter**: [paymentProviders.ts](file:///c:/CAMPUS/supabase/functions/_shared/paymentProviders.ts) defines `PaymentProviderAdapter` and implements `RazorpayProviderAdapter` using Web Crypto HMAC-SHA256 + constant-time hex comparison.
- **Checkout Edge Function**: [payment-checkout](file:///c:/CAMPUS/supabase/functions/payment-checkout/handler.ts) validates Supabase JWT callers, verifies payer ownership on `payment_orders`, returns an explicit `503 provider_not_configured` if Razorpay secrets are absent (never forging payment confirmation), and double-verifies payments via BOTH HMAC checkout signature AND server-to-server `fetchPaymentStatus()` before calling `service_verify_checkout_payment`.
- **Webhook Edge Function**: [payment-webhook](file:///c:/CAMPUS/supabase/functions/payment-webhook/handler.ts) verifies `x-razorpay-signature` against raw JSON body with `RAZORPAY_WEBHOOK_SECRET` and executes idempotent `service_process_payment_webhook` (`service_role` only). Stale failure events cannot downgrade already `captured` / `refunded` orders.

---

## 4. Subscriptions, Promotions, Ticketing & Ledger Rules

- **Subscriptions**: `get_org_subscription_entitlements()` resolves unsubscribed workspaces cleanly to `free`. Upgrades/switches create server-side `payment_orders`; free switches succeed cleanly; renewals include a 7-day `grace_until`.
- **Promoted Listings**: `request_opportunity_promotion()` verifies the organization is `verified` + `active`, the job is `published` and non-expired, computes server-side pricing with subscription discounts, requires verified payment -> `pending_review`, and goes live only upon `staff_review_opportunity_promotion` approval. Visibly labeled `Sponsored · <tier>` in [Opportunities.tsx](file:///c:/CAMPUS/src/components/Opportunities.tsx).
- **Atomic Ticketing & QR Check-In**: `reserve_event_ticket_order()` locks `event_ticket_types` `FOR UPDATE`, releases expired reservations first (`release_expired_ticket_reservations`), enforces `max_per_user` & remaining stock, and mints tickets ONLY inside `_record_order_settlement()` after confirmed capture. `check_in_event_ticket()` validates organizer authority and rejects cancelled/refunded/already-checked-in tickets (`23505`). Offline QR rendering reuses `QrCodeCard` + `qrCode.ts`.
- **Ledger & Commissions**: All currency values use integer paise (`bigint`). Commission split computes `((gross * bps) + 5000) / 10000`. Refunds insert negative `refund_reversal` rows referencing `parent_entry_id` rather than mutating original entries.

---

## 5. Required Environment Variables & Provider Setup

No payment secrets are shipped in client `VITE_*` variables. Set these **Supabase Edge Function secrets** before enabling live/sandbox payments:

| Secret | Where Used | Purpose |
| --- | --- | --- |
| `RAZORPAY_KEY_ID` | `payment-checkout` | Public/API Key ID for Razorpay Order API & Checkout SDK |
| `RAZORPAY_KEY_SECRET` | `payment-checkout` | Secret key for REST auth, `verifyCheckoutSignature`, & refunds |
| `RAZORPAY_WEBHOOK_SECRET` | `payment-webhook` | Signing secret for `x-razorpay-signature` raw-body verification |
| `SUPABASE_URL` | Edge Functions | Project REST/RPC URL (standard Supabase runtime env) |
| `SUPABASE_SERVICE_ROLE_KEY` | Edge Functions | Service-role key for `service_*` reconciliation RPCs |

### Razorpay Sandbox Setup
1. Create a Razorpay Test Mode key pair (`rzp_test_...`).
2. Add webhook endpoint pointing to `<SUPABASE_URL>/functions/v1/payment-webhook` subscribed to `payment.captured`, `payment.failed`, `order.paid`, and `refund.processed`, using `RAZORPAY_WEBHOOK_SECRET`.
3. Configure secrets in Supabase (`supabase secrets set RAZORPAY_KEY_ID=... RAZORPAY_KEY_SECRET=... RAZORPAY_WEBHOOK_SECRET=...`) and deploy migrations `0116`–`0122` + Edge Functions `payment-checkout` and `payment-webhook`.

---

## 6. Verification & Remaining Blockers

- **Automated Verification Executed**: `npx tsc -b`, `npm run build`, full `npx tsx --test` suite (including [monetization.test.ts](file:///c:/CAMPUS/src/lib/monetization.test.ts)), `git diff --check`, and `graphify update .`.
- **Not Yet Live-Tested / Blocked**:
  - Live Razorpay sandbox/production checkout and live webhook delivery are **blocked on provisioning `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`** and deploying Edge Functions + remote SQL migrations `0116`–`0122`.
  - No remote SQL deployment, commit, push, or Android APK release was performed in Pass 6.
