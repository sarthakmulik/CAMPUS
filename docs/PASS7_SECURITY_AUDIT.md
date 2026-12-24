# CAMPUS — Pass 7: Full-System Security Audit, Staging Readiness & Release Gate Report

**Date:** 2026-12-23  
**Scope:** Local Passes 1–6 (`0116`–`0122`), Payment Edge Functions (`payment-checkout`, `payment-webhook`, `_shared/paymentProviders.ts`), and integrated CAMPUS React/TypeScript frontend (`src/lib/`, `src/components/organizations/`, `src/components/`).  
**Environment Boundary:** Local repository audit and verification only. **Zero production database changes, zero production Edge deploys, zero live charges, zero git commits/pushes, and zero APK releases were performed.**

---

## 1. Executive Summary & Overall Release Verdict

**Verdict:** **PASS WITH STAGING BLOCKER FOR LIVE DB/SANDBOX EXECUTION**  
- **Local Code, SQL Static Audit, TypeScript, Vite Build & Automated Security Tests:** **READY FOR STAGING** (`310/310` automated tests pass, `tsc -b` passes, `vite build` passes across 2,628 modules).
- **Live Remote Staging Database & Payment Sandbox Execution:** **BLOCKED — NO STAGING ENVIRONMENT CONFIGURED.**  
  - `supabase/.temp/project-ref` is currently linked to `ggjdhqokzdidmucvxrgz` (**CAMPUS Production**), and `supabase projects list` returned `Invalid access token`. Therefore, per strict safety rules, zero remote migrations (`0116`–`0122`) or Edge Function deployments were executed against `ggjdhqokzdidmucvxrgz`.
  - Root `.env` defines only `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and `VITE_VAPID_PUBLIC_KEY`. Server Edge secrets (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`) are unset locally and untested against live Razorpay sandbox endpoints.

Pass 7 identified **7 real security, concurrency, PostgREST compatibility, and Edge/UI error-handling bugs** across Passes 1–6 and fixed all 7 cleanly with new regression tests.

---

## 2. Baseline Inventory & Migration Sequence (`0116`–`0122`)

All seven additive migrations exist locally in strict sequential order after deployed calling core `0115_campus_calling_core.sql`:

1. `supabase/migrations/0116_organizations_foundation.sql` — `public.organizations`, parent-child hierarchy integrity triggers, read-only baseline RLS (`anon`/`authenticated` `SELECT` only).
2. `supabase/migrations/0117_organization_memberships.sql` — `public.organization_members`, `public.organization_invitations`, last-owner protection trigger, non-recursive `SECURITY DEFINER` role helpers, RPC-only mutations.
3. `supabase/migrations/0118_organization_verification.sql` — `organization_verification_requests`, immutable `organization_verification_history`, anti-self-review staff guards, signed document path bounds (`validate_org_doc_references`).
4. `supabase/migrations/0119_hybrid_events_and_orgs.sql` — `event_manager` role, `public.events` org columns + source integrity trigger, capacity row locking in `register_event`/`cancel_registration`, cover media authorization in `can_view_media_object`/`authorize_media_access`.
5. `supabase/migrations/0120_campus_careers_system.sql` — `public.opportunities` evolution, `opportunity_applications`, `opportunity_application_notes`, immutable application history, private `career-resumes` bucket storage RLS policies.
6. `supabase/migrations/0121_advanced_recruitment_ats.sql` — `interviewer` role, configurable ATS stages, `opportunity_application_assignments`, interviews & private panel feedback, assessments, `candidate_career_profiles`, `placement_drives`, `placement_outcomes`, `opportunity_application_messages`, analytics RPCs.
7. `supabase/migrations/0122_monetization_and_payments.sql` — `monetization_commission_rules`, `subscription_plans`, `payment_orders`, `payment_transactions`, `payment_webhook_events`, immutable `financial_ledger_entries`, `organization_subscriptions`, `billing_invoices`, `opportunity_promotions`, paid event ticketing (`event_ticket_types`, `event_ticket_orders`, `event_tickets`), `ad_campaigns` billing columns, `payment_refunds`, `payment_disputes`, service-only payment settlement/webhook/refund RPCs, and plan entitlement enforcement triggers.

Edge Functions audited:
- `supabase/functions/_shared/paymentProviders.ts`
- `supabase/functions/payment-checkout/index.ts` & `handler.ts`
- `supabase/functions/payment-webhook/index.ts` & `handler.ts`

Frontend modules audited:
- `src/lib/organizations.ts`, `src/lib/events.ts`, `src/lib/careers.ts`, `src/lib/monetization.ts`, `src/lib/navHistory.ts`
- `src/components/organizations/` (`WorkspaceSwitcher.tsx`, `OrgStudio.tsx`, `OrgVerificationPanel.tsx`, `OrgEventsPanel.tsx`, `OrgCareersPanel.tsx`, `OrgInterviewsPanel.tsx`, `OrgPlacementPanel.tsx`, `OrgAnalyticsPanel.tsx`, `OrgBillingPanel.tsx`, `PaymentCheckoutSheet.tsx`, `StaffOrgVerificationTab.tsx`, `StaffFinanceTab.tsx`)
- `src/components/EventDetail.tsx`, `src/components/EventTicketsPanel.tsx`, `src/components/Events.tsx`, `src/components/Opportunities.tsx`, `src/components/ads/BrandStudio.tsx`, `src/components/StaffConsole.tsx`, `src/styles.organizations.css`.

---

## 3. Critical & High-Severity Issues Found and Fixed in Pass 7

| Severity | Area | Finding | Fix Applied |
|---|---|---|---|
| **High** | `0121` SQL / PostgREST | **Ambiguous RPC Overloads (`42725` / `PGRST203`)**: `apply_to_opportunity` defined both 10-arg (`default false`) and 9-arg wrapper functions; `add_application_private_note` defined both 3-arg (`default 'general'`) and 2-arg wrapper functions. Any 9-arg or 2-arg PostgreSQL/PostgREST call is ambiguous and fails at runtime. | Dropped legacy 9-arg and 2-arg wrapper definitions (`drop function if exists ...`) in `0121`, retaining a single canonical function per RPC with trailing `DEFAULT` arguments for backward compatibility. |
| **High** | `0122` + `payment-checkout` | **Concurrent Double-Refund Race + Ignored `serviceRpc` Failures**: `issue_refund` checked refund status cleanly via `SELECT`, then invoked Razorpay without atomically claiming `'processing'`. Furthermore, `serviceRpc()` in `_shared/callDb.ts` returns `{ ok: false }` instead of throwing — so failures in `service_attach_provider_order`, `service_verify_checkout_payment`, `service_finalize_refund`, and webhook RPCs could go undetected! | Added `service_claim_refund_processing(uuid, uuid)` (`FOR UPDATE` atomic lock transitioning `requested`/`approved`/`failed` -> `'processing'`, revoked from `public`/`anon`/`authenticated`, granted to `service_role` only). Updated all `serviceRpc` calls in `payment-checkout/handler.ts` and `payment-webhook/handler.ts` to inspect `.ok` strictly and abort with HTTP 409 / 502 / 500 on failure. |
| **High** | `0122` + `payment-webhook` | **Unprocessed Refund & Dispute Webhooks**: `service_process_payment_webhook` only handled `payment.captured`, `order.paid`, and `payment.failed`. `refund.processed`, `refund.failed`, `payment.dispute.created`, `payment.dispute.won`, and `payment.dispute.lost` hit the generic fallback branch and marked `processed` with zero DB/ledger updates. Razorpay refund/dispute payloads also carry `payment_id` without `order_id`. | Extended `payment-webhook/handler.ts` to extract `refund.entity` and `dispute.entity` IDs/amounts/payment IDs; updated `service_process_payment_webhook` to fall back to `provider_payment_id` lookup, invoke `service_finalize_refund` for refund events, upsert `payment_disputes`, and insert immutable `dispute_hold` / `dispute_release` ledger entries. |
| **High** | `0122` Ticketing | **Paid Ticket Audience & Eligibility Bypass**: `reserve_event_ticket_order` did not verify `is_event_visible_to(v_ev.id, v_uid)`, `reg_eligibility` (`college` / `community`), verified+active organization gate, registration dates (`reg_opens_at`/`reg_deadline`/`ends_at`), or event-wide `events.capacity`. `upsert_event_ticket_type` allowed lowering tier `quantity_total` below sold+reserved tickets. | Hardened `reserve_event_ticket_order` with all visibility, eligibility, organization verification, registration-window, and overall event capacity checks; hardened `upsert_event_ticket_type` with cancelled-event rejection, string bounds, and sold+reserved capacity floor checks. |
| **High** | `src/lib/monetization.ts` | **`supabase.functions.invoke` Non-2xx Error Masking**: On HTTP 503 (`provider_not_configured`), `@supabase/supabase-js` returns `data = null` and `error = FunctionsHttpError` with the JSON body in `error.context`. Consequently `PaymentCheckoutSheet` failed to recognize `provider_not_configured` and showed a generic error instead of the clean setup banner. | Added `extractEdgeErrorPayload()` reading `error.context.clone().json()` so `provider_not_configured` renders the dedicated sandbox notice and real server errors (`invalid_payment_signature`, `order_expired`, `payment_not_captured_or_amount_mismatch`) surface clearly. |

---

## 4. Medium & Low Issues Found and Fixed in Pass 7

| Severity | Area | Finding | Fix Applied |
|---|---|---|---|
| **Medium** | `0122` Quotas | **Subscription Entitlements Not Enforced Server-Side**: `get_org_subscription_entitlements()` computed `max_active_jobs`, `max_active_events`, and `max_team_members` accurately for display, but direct RPC inserts/updates were not blocked when limits were exceeded. | Added `enforce_org_subscription_entitlements()` trigger (`BEFORE INSERT OR UPDATE`) on `opportunities`, `events`, and `organization_members` enforcing plan limits on active transitions (bypassing `is_admin()` cleanly). |
| **Medium** | `0119` Club Events | **`save_club_event` Lacked Cover URL Validation**: Unlike `create_event`/`update_event`, `save_club_event` stored raw `p_cover_url` strings without `is_valid_event_cover_url()`. | Added `is_valid_event_cover_url(v_cover, v_uid)` check on new/modified club event cover URLs inside `save_club_event`. |
| **Medium** | `0117` Email Invites | **Email Invitation Matching Without Confirmed Email Check**: `respond_org_invite` and `list_my_org_invites` matched `lower(u.email) = lower(oi.invited_email)` without checking `u.email_confirmed_at is not null`. | Required `u.email_confirmed_at is not null` for email-based org invite visibility and acceptance. |
| **Low** | `PaymentCheckoutSheet.tsx` | **Callback Reference Effect Re-Initialization**: `initCheckout` depended on `onVerified` prop reference, risking re-invocation of `create_order` if a parent re-rendered inline callbacks during checkout. | Stored `onVerified` in a ref (`onVerifiedRef`) so `initCheckout` re-runs only when `order.id`, `order.amount_minor`, or `order.status` changes. |

---

## 5. Architecture & Cross-Pass Audit Summary

### Authentication, Onboarding & Privileges
- Shared Supabase Auth session is preserved (`AuthProvider` untouched); student `college_id` requirement and 6-step `OnboardingWizard` remain intact.
- Organizations are pure workspace entities tied to existing user profiles; zero duplicate login systems exist.
- Suspended account checks (`account_can_write` + `assert_caller_not_suspended` triggers + `p.account_status <> 'suspended'` in role helpers) apply across orgs, verification, events, ATS, and payments.
- `profiles.role` and `staff_accounts` privilege escalation paths remain locked behind `is_admin()` / `has_op(...)` with anti-self-review enforcement in `0118` (`submitted_by = v_uid`, `created_by = v_uid`, or `is_org_member`).

### RLS, Storage & Media Privacy
- All new tables in `0116`–`0122` enable RLS and revoke direct client `INSERT`/`UPDATE`/`DELETE`; mutations execute exclusively via `SECURITY DEFINER` RPCs.
- Append-only / immutable tables (`organization_verification_history`, `opportunity_application_history`, `financial_ledger_entries`) enforce update/delete blocking triggers.
- `payment_webhook_events` and all `service_*` RPCs (`service_attach_provider_order`, `service_verify_checkout_payment`, `service_claim_refund_processing`, `service_process_payment_webhook`, `service_finalize_refund`) have `REVOKE ALL FROM public, anon, authenticated` and `GRANT EXECUTE TO service_role` only.
- `career-resumes` bucket (`0120`) and `org-verification-docs` bucket (`0118`) scope private objects to verified paths/UUID ownership and authorized reviewers.
- `event_tickets.qr_token` and `event_ticket_orders` `SELECT` policies restrict visibility to the ticket holder, authorized org event managers, event creator, and `finance.read` staff.

### Payment Gateway & Financial Integrity
- Zero secret keys exist in `src/` or `.env.example` (verified). `publicCheckoutKeyId()` exposes only `RAZORPAY_KEY_ID` (public merchant ID) after `create_order` checks ownership and expiry.
- Client pricing parameters do not exist on purchase RPCs (`start_subscription_order`, `request_opportunity_promotion`, `reserve_event_ticket_order`) — prices, discounts, and currency splits are calculated server-side in integer minor units (paise).
- `verify_payment` performs three-step server validation: caller/order ownership -> HMAC-SHA256 `order_id|payment_id` verification -> server-to-server Razorpay Payment API fetch checking `status === 'captured'`, matching `order_id`, and exact `amount_minor`.
- `payment-webhook` verifies `x-razorpay-signature` via constant-time comparison over the raw unparsed request body (`rawBody`), logs every attempt to `payment_webhook_events`, prevents out-of-order `payment.failed` downgrades on captured orders, and guarantees ledger charge/reversal idempotency.

---

## 6. Deferred / Post-Staging Recommendations (Informational)

1. **`SET search_path = ''` Uniformity on Legacy Event/Career Wrappers**: Notice `list_opportunities` (`0120`), `register_event` (`0122`), and several event RPCs in `0119` (`create_event`, `update_event`, `publish_event`, `save_club_event`, `cancel_registration`, `report_event`, `list_saved_items`, `list_events`, `event_detail`, `list_org_events`) preserve the historical `SET search_path = public` signature from pre-Pass 1 event migrations. All table/function references in them are `public.*`-qualified; migrating them to `SET search_path = ''` can be verified against a live staging schema dump once staging access is configured.
2. **Pre-existing Nondeterministic Fuzz Test**: `src/lib/pulse/engine.test.ts:213` (`quizScore fuzz`) relies on 200 iterations of `Math.random()` where each valid trial probability is `1/96` (~12.3% chance of `scored === 0` failing flakily; failed on 1 baseline run, passed on the final verification run). Left unmodified per scope rules; replacing `Math.random()` with a deterministic PRNG or higher iteration count is recommended separately.
3. **Paid Event Automated Cancellation Refunds**: Cancelling a paid event currently stops future ticket sales/check-ins; attendees can request refunds via `My Tickets -> Request Refund`. A bulk organizer-initiated refund-all flow can be added in a future monetization enhancement pass if desired.

---

## 7. Staging Database & Payment Sandbox Status

- **Remote Supabase Staging Verification (`Phase 4` & `Phase 5`):** **NOT EXECUTED (Blocked by missing staging project & token)**
  - `supabase --version`: `3.2.0`
  - `supabase/.temp/project-ref`: `ggjdhqokzdidmucvxrgz` (**PRODUCTION project — untouched**)
  - `supabase projects list`: failed (`Invalid access token`)
  - Exact staging prerequisite: Link a dedicated non-production Supabase staging ref with authenticated CLI access (`supabase login` or `SUPABASE_ACCESS_TOKEN`), apply `0116`–`0122` to staging only, deploy `payment-checkout` & `payment-webhook` to staging, and configure Razorpay test keys (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`) as staging Edge secrets.

---

## 8. Final Post-Fix Verification Ledger

All checks below ran **after all Pass 7 edits**:

- `npx tsc -b`: **PASS** (0 errors)
- `npm run build` (`tsc -b && vite build`, Vite v6.4.4, 2,628 modules): **PASS** (`dist/` built cleanly)
- Complete repository test run (`npx tsx --test` across all `*.test.ts` files in `src/` and `supabase/tests/`): **310/310 PASS** (`0` failed, `0` skipped, `0` cancelled), including:
  - `supabase/tests/phase7_security_audit.test.ts` (4 tests covering `0117`–`0122` SQL contracts, concurrent double-refund lock + RBAC 403/409, refund/dispute webhook extraction, and frontend Edge error extraction)
  - `supabase/tests/phase6_payment_functions.test.ts` (3 tests)
  - `src/lib/monetization.test.ts`, `src/lib/careers.test.ts`, `src/lib/organizations.test.ts`, `src/lib/events.hybrid.test.ts`, `src/lib/communities.test.ts`, `src/lib/calls/*.test.ts`, `src/features/imposter/**/*.test.ts`, `src/features/skribbl/**/*.test.ts`, `src/services/*.test.ts`, `supabase/tests/hybrid_media_functions.test.ts`
- `git diff --check`: **PASS** (0 whitespace errors)
- `graphify update .`: **PASS** (`6285` nodes, `17392` edges, `208` communities)

---

## 9. Production Release Checklist (Before Any Future Deploy)

1. Provision/authenticate a dedicated **staging** Supabase project and apply `0116`–`0122` there first; run multi-role RLS & two-account integration verification against staging.
2. Configure Razorpay **test/live** Edge secrets (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`) via `supabase secrets set` (never commit to `.env` or repo).
3. Deploy `payment-checkout` and `payment-webhook` Edge Functions (`payment-webhook` with `--no-verify-jwt` because webhook authenticity uses HMAC-SHA256 raw-body verification rather than Supabase user JWTs; `payment-checkout` validates caller JWT inside handler).
4. Configure Razorpay Webhook dashboard endpoint (`https://<project>.supabase.co/functions/v1/payment-webhook`) for `payment.captured`, `order.paid`, `payment.failed`, `refund.processed`, `refund.failed`, `payment.dispute.created`, `payment.dispute.won`, `payment.dispute.lost`.
5. Run final manual Android APK device smoke QA across Auth, Org Switcher, Verification Upload, Paid Events/QR Pass, Careers ATS, Calling, and Communities before approving production rollout.
