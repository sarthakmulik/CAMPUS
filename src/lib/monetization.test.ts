import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { createElement } from 'react'
// @ts-expect-error react-dom/server.browser shares renderToStaticMarkup signature
import { renderToStaticMarkup as renderHtml } from 'react-dom/server.browser'

;(globalThis as { React?: unknown }).React = React

import {
  calculateCommissionSplit,
  formatMinorInr,
  isPaymentsEnabled,
  startSubscriptionOrder,
  requestOpportunityPromotion,
  startPaidCampaignOrder,
  requestPaymentRefund,
  createProviderCheckoutSession,
  issueRefundViaEdge,
} from './monetization'
import { isMarketplaceMediaEnabled } from './marketplace'
import { OrgBillingPanel } from '../components/organizations/OrgBillingPanel'
import { StaffFinanceTab } from '../components/organizations/StaffFinanceTab'
import { MyTicketsView, EventTicketingBox } from '../components/EventTicketsPanel'
import { PaymentCheckoutSheet } from '../components/organizations/PaymentCheckoutSheet'
import type { Organization } from './organizations'

const ROOT = process.cwd()
const MIGRATION_0122 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/0122_monetization_and_payments.sql'),
  'utf8',
)
const ENV_EXAMPLE = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8')

function makeOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Acme Hiring',
    slug: 'acme-hiring',
    org_type: 'company',
    description: 'Engineering partner',
    logo_url: null,
    cover_url: null,
    website_url: 'https://acme.example.com',
    contact_email: 'billing@acme.example.com',
    parent_org_id: null,
    parent_org_name: null,
    college_id: null,
    college_name: null,
    department_id: null,
    linked_club_id: null,
    linked_brand_id: null,
    verification_status: 'verified',
    verified_at: '2026-12-22T12:00:00Z',
    status: 'active',
    created_by: '33333333-3333-4333-8333-333333333333',
    created_at: '2026-12-22T10:00:00Z',
    updated_at: '2026-12-22T10:00:00Z',
    my_role: 'owner',
    my_status: 'active',
    member_count: 3,
    ...overrides,
  }
}

test('Minor currency formatter and integer basis-point commission math avoid float rounding drift', () => {
  assert.equal(formatMinorInr(49900), '₹499')
  assert.equal(formatMinorInr(19950), '₹199.50')
  assert.equal(formatMinorInr(-25000), '-₹250')

  const ticketSplit = calculateCommissionSplit({
    grossMinor: 100000, // ₹1,000 ticket order
    commissionBps: 500, // 5% platform fee = 5000
    providerFeeBps: 200, // 2% provider fee = 2000
    orgReceivesPayout: true,
  })
  assert.equal(ticketSplit.platformCommissionMinor, 5000)
  assert.equal(ticketSplit.providerFeeMinor, 2000)
  assert.equal(ticketSplit.orgPayableMinor, 93000)

  const subSplit = calculateCommissionSplit({
    grossMinor: 299900,
    commissionBps: 0,
    providerFeeBps: 200,
    orgReceivesPayout: false,
  })
  assert.equal(subSplit.orgPayableMinor, 0)
  assert.equal(subSplit.providerFeeMinor, 5998)
})

test('Migration 0122 enforces ledger immutability, atomic ticket locks, duplicate webhook/check-in rejection, free event parity, and zero client secrets', () => {
  // Immutable ledger & reversal entries
  assert.match(MIGRATION_0122, /Financial ledger entries are immutable/i)
  assert.match(MIGRATION_0122, /'refund_reversal'/i)
  assert.match(MIGRATION_0122, /revoke insert, update, delete on public\.financial_ledger_entries from anon, authenticated/i)

  // Webhook idempotency + out-of-order regression defense + service_role exclusive grants
  assert.match(MIGRATION_0122, /constraint payment_webhook_provider_event_uniq unique \(provider, event_id\)/i)
  assert.match(MIGRATION_0122, /ignored_out_of_order/i)
  assert.match(MIGRATION_0122, /revoke all on function public\.service_process_payment_webhook[\s\S]*from public, anon, authenticated/i)
  assert.match(MIGRATION_0122, /grant execute on function public\.service_process_payment_webhook[\s\S]*to service_role/i)

  // Atomic ticketing, expired hold cleanup, free event parity, paid event bypass block, duplicate check-in lock
  assert.match(MIGRATION_0122, /from public\.event_ticket_types where id = p_ticket_type_id for update/i)
  assert.match(MIGRATION_0122, /perform public\.release_expired_ticket_reservations/i)
  assert.match(MIGRATION_0122, /This is a paid ticketed event\. Purchase a verified ticket to register/i)
  assert.match(MIGRATION_0122, /Ticket already checked in/i)

  // Promotion verified & published lock + moderation gate
  assert.match(MIGRATION_0122, /Only verified, active organizations can promote opportunities/i)
  assert.match(MIGRATION_0122, /Only live published opportunities can be promoted/i)
  assert.match(MIGRATION_0122, /create or replace function public\.staff_review_opportunity_promotion/i)

  // Refunds cross-org isolation
  assert.match(MIGRATION_0122, /Unauthorized to request a refund for this payment/i)

  // Zero secret exposure in VITE client env
  assert.equal(/VITE_.*(RAZORPAY|SECRET|WEBHOOK)/i.test(ENV_EXAMPLE), false)

  // Exclusions preserved (no crypto/wallets/AI ranking/duplicate operational tables)
  assert.equal(/\bcreate table[^;]*\bpublic\.(user_wallets|wallet_balances|crypto_payments)\b/i.test(MIGRATION_0122), false)
})

test('Pass 6 monetization panels render safely under SSR without crashes', () => {
  const billingHtml = renderHtml(
    createElement(OrgBillingPanel, { organization: makeOrg(), notify: () => undefined }),
  )
  assert.match(billingHtml, /Loading plans/)

  const financeHtml = renderHtml(
    createElement(StaffFinanceTab, { flash: () => undefined, bump: () => undefined }),
  )
  assert.match(financeHtml, /Loading financial console/)

  const ticketsGuestHtml = renderHtml(
    createElement(MyTicketsView, {
      signedIn: false,
      onRequireAuth: () => undefined,
      onOpenEvent: () => undefined,
      notify: () => undefined,
    }),
  )
  assert.match(ticketsGuestHtml, /Sign in to view your event tickets/)

  const ticketBoxHtml = renderHtml(
    createElement(EventTicketingBox, {
      eventId: 'evt-1',
      canManage: true,
      signedIn: true,
      onRequireAuth: () => undefined,
      onPurchased: () => undefined,
      notify: () => undefined,
    }),
  )
  assert.match(ticketBoxHtml, /Organizer Ticketing/)

  const checkoutSheetHtml = renderHtml(
    createElement(PaymentCheckoutSheet, {
      order: {
        id: 'ord-1',
        order_number: 'ORD-1',
        payer_user_id: 'user-1',
        organization_id: null,
        order_kind: 'event_ticket',
        target_id: 'tgt-1',
        provider: 'unconfigured',
        provider_order_id: null,
        provider_payment_id: null,
        amount_minor: 50000,
        currency: 'INR',
        status: 'created',
        failure_reason: null,
        expires_at: '2099-01-01T00:00:00Z',
        paid_at: null,
        metadata: {},
        created_at: '2026-12-24T00:00:00Z',
      },
      onClose: () => undefined,
      onVerified: () => undefined,
      notify: () => undefined,
    }),
  )
  assert.doesNotMatch(checkoutSheetHtml, /Pay with Razorpay/)
})

test('Pilot launch defaults keep payments/Razorpay/settlements & unverified Marketplace photo upload disabled while enforcing offline-deal notice', async () => {
  assert.equal(isPaymentsEnabled(), false)
  assert.equal(isMarketplaceMediaEnabled(), false)

  await assert.rejects(
    startSubscriptionOrder('org-1', 'starter_org', 'monthly'),
    /disabled for the initial CAMPUS release/i,
  )
  await assert.rejects(
    requestOpportunityPromotion({ opportunityId: 'opp-1', placementType: 'featured', durationDays: 7 }),
    /disabled for the initial CAMPUS release/i,
  )
  await assert.rejects(
    startPaidCampaignOrder({ campaignId: 'camp-1', orgId: 'org-1', budgetMinor: 50000 }),
    /disabled for the initial CAMPUS release/i,
  )
  await assert.rejects(
    requestPaymentRefund({ paymentOrderId: 'ord-1', reason: 'cancelled' }),
    /disabled for the initial CAMPUS release/i,
  )
  await assert.rejects(
    createProviderCheckoutSession('ord-1'),
    /disabled for the initial CAMPUS release/i,
  )
  await assert.rejects(
    issueRefundViaEdge('ref-1'),
    /disabled for the initial CAMPUS release/i,
  )

  const listingDetailSrc = fs.readFileSync(path.join(ROOT, 'src/components/ListingDetail.tsx'), 'utf8')
  const wizardSrc = fs.readFileSync(path.join(ROOT, 'src/components/CreateListingWizard.tsx'), 'utf8')
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8')
  const offlineNotice = 'Meet the seller, inspect the product and complete your deal offline. CAMPUS does not collect or process payments.'
  assert.equal(listingDetailSrc.includes(offlineNotice), true)
  assert.equal(wizardSrc.includes(offlineNotice), true)
  assert.equal(appSrc.includes(offlineNotice), true)
})
