import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { hmacSha256Hex } from '../functions/_shared/paymentProviders.ts'
import { createPaymentCheckoutHandler } from '../functions/payment-checkout/handler.ts'
import { createPaymentWebhookHandler } from '../functions/payment-webhook/handler.ts'

function makeEnv(values: Record<string, string | undefined>) {
  return (key: string) => values[key]
}

test('Pass 7 SQL security contracts across migrations 0117-0122', () => {
  const m117 = readFileSync(resolve('supabase/migrations/0117_organization_memberships.sql'), 'utf8')
  const m119 = readFileSync(resolve('supabase/migrations/0119_hybrid_events_and_orgs.sql'), 'utf8')
  const m121 = readFileSync(resolve('supabase/migrations/0121_advanced_recruitment_ats.sql'), 'utf8')
  const m122 = readFileSync(resolve('supabase/migrations/0122_monetization_and_payments.sql'), 'utf8')

  // 0117: Email invites require confirmed auth.users email
  assert.match(m117, /u\.email_confirmed_at is not null/)

  // 0119: save_club_event validates cover URLs
  assert.match(m119, /is_valid_event_cover_url\(v_cover,\s*v_uid\)/)

  // 0121: Zero ambiguous PostgREST overloads for apply_to_opportunity / add_application_private_note
  assert.match(m121, /drop function if exists public\.apply_to_opportunity\(/i)
  assert.match(m121, /drop function if exists public\.add_application_private_note\(/i)
  const applyDefs = m121.match(/create or replace function public\.apply_to_opportunity\(/g) ?? []
  const noteDefs = m121.match(/create or replace function public\.add_application_private_note\(/g) ?? []
  assert.equal(applyDefs.length, 1, 'Expected single canonical apply_to_opportunity signature')
  assert.equal(noteDefs.length, 1, 'Expected single canonical add_application_private_note signature')

  // 0122: Paid ticketing enforces visibility, college/community eligibility & capacity
  assert.match(m122, /is_event_visible_to\(v_ev\.id,\s*v_uid\)/)
  assert.match(m122, /v_ev\.reg_eligibility = 'college'/)
  assert.match(m122, /v_ev\.reg_eligibility = 'community'/)

  // 0122: Double-refund lock & refund/dispute webhooks & ledger immutability + plan entitlements
  assert.match(m122, /create or replace function public\.service_claim_refund_processing\(/)
  assert.match(m122, /revoke all on function public\.service_claim_refund_processing\(uuid, uuid\) from public, anon, authenticated/i)
  assert.match(m122, /grant execute on function public\.service_claim_refund_processing\(uuid, uuid\) to service_role/i)
  assert.match(m122, /elsif p_event_type in \('refund\.processed', 'refund\.failed'\)/)
  assert.match(m122, /'payment\.dispute\.created', 'payment\.dispute\.won', 'payment\.dispute\.lost'/)
  assert.match(m122, /create or replace function public\.enforce_org_subscription_entitlements\(\)/)
  assert.match(m122, /trg_opportunities_plan_entitlements/)
  assert.match(m122, /trg_events_plan_entitlements/)
  assert.match(m122, /trg_org_members_plan_entitlements/)
})

test('payment-checkout issue_refund enforces staff finance RBAC and atomic processing lock against concurrent double refunds', async () => {
  const envBase = {
    SUPABASE_URL: 'https://proj.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'srv_key',
    PAYMENTS_ENABLED: 'true',
    RAZORPAY_KEY_ID: 'rzp_test_1',
    RAZORPAY_KEY_SECRET: 'rzp_sec_1',
    RAZORPAY_WEBHOOK_SECRET: 'wh_sec_1',
  }

  let refundApiCalled = false
  const deniedHandler = createPaymentCheckoutHandler({
    env: makeEnv(envBase),
    verifyAuth: async () => ({ id: 'staff-no-scope', jwt: 'jwt', apikey: 'anon' }),
    fetcher: (async (url: RequestInfo | URL) => {
      if (String(url).includes('/rpc/can_access_staff_finance')) {
        return new Response('false', { status: 200 })
      }
      refundApiCalled = true
      return new Response('{}', { status: 200 })
    }) as typeof fetch,
  })
  const deniedRes = await deniedHandler(
    new Request('https://fn.local/payment-checkout', {
      method: 'POST',
      body: JSON.stringify({ action: 'issue_refund', refundId: '11111111-1111-4111-8111-111111111111' }),
    }),
  )
  assert.equal(deniedRes.status, 403)
  assert.equal(refundApiCalled, false)

  // Concurrent double-click: service_claim_refund_processing rejects because row is already 'processing'
  let razorpayRefundCalls = 0
  const raceHandler = createPaymentCheckoutHandler({
    env: makeEnv(envBase),
    verifyAuth: async () => ({ id: 'staff-finance-1', jwt: 'jwt', apikey: 'anon' }),
    fetcher: (async (url: RequestInfo | URL) => {
      const s = String(url)
      if (s.includes('/rpc/can_access_staff_finance')) {
        return new Response('true', { status: 200 })
      }
      if (s.includes('payment_refunds')) {
        return new Response(
          JSON.stringify([
            {
              id: '22222222-2222-4222-8222-222222222222',
              payment_order_id: '33333333-3333-4333-8333-333333333333',
              amount_minor: 49900,
              reason: 'Event cancelled',
              status: 'requested',
            },
          ]),
          { status: 200 },
        )
      }
      if (s.includes('payment_orders')) {
        return new Response(
          JSON.stringify([
            {
              id: '33333333-3333-4333-8333-333333333333',
              provider_payment_id: 'pay_captured_1',
              amount_minor: 49900,
            },
          ]),
          { status: 200 },
        )
      }
      if (s.includes('/rpc/service_claim_refund_processing')) {
        return new Response(
          JSON.stringify({ message: 'Refund cannot be claimed in state processing.' }),
          { status: 409 },
        )
      }
      if (s.includes('api.razorpay.com')) {
        razorpayRefundCalls += 1
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch,
  })
  const raceRes = await raceHandler(
    new Request('https://fn.local/payment-checkout', {
      method: 'POST',
      body: JSON.stringify({ action: 'issue_refund', refundId: '22222222-2222-4222-8222-222222222222' }),
    }),
  )
  assert.equal(raceRes.status, 409)
  assert.equal(razorpayRefundCalls, 0)
})

test('payment-webhook extracts refund and dispute payment_id/amount cleanly', async () => {
  const rpcCalls: Record<string, unknown>[] = []
  const handler = createPaymentWebhookHandler({
    env: makeEnv({
      SUPABASE_URL: 'https://proj.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'srv_key',
      RAZORPAY_WEBHOOK_SECRET: 'wh_secret_123',
    }),
    fetcher: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      rpcCalls.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ applied: true }), { status: 200 })
    }) as typeof fetch,
  })

  const dispBody = JSON.stringify({
    event: 'payment.dispute.created',
    payload: {
      dispute: {
        entity: {
          id: 'disp_123',
          payment_id: 'pay_disputed_1',
          amount: 99900,
          reason_code: 'fraudulent',
        },
      },
    },
  })
  const sig = await hmacSha256Hex('wh_secret_123', dispBody)
  const res = await handler(
    new Request('https://fn.local/payment-webhook', {
      method: 'POST',
      headers: {
        'x-razorpay-signature': sig,
        'x-razorpay-event-id': 'evt_disp_1',
      },
      body: dispBody,
    }),
  )
  assert.equal(res.status, 200)
  assert.equal(rpcCalls.length, 1)
  assert.equal(rpcCalls[0]!.p_provider_payment_id, 'pay_disputed_1')
  assert.equal(rpcCalls[0]!.p_amount_minor, 99900)
  assert.equal(rpcCalls[0]!.p_event_type, 'payment.dispute.created')
})

test('Frontend monetization Error helper parses non-2xx FunctionsHttpError context cleanly', () => {
  const src = readFileSync(resolve('src/lib/monetization.ts'), 'utf8')
  assert.match(src, /extractEdgeErrorPayload/)
  assert.match(src, /provider_not_configured/)
})
