import test from 'node:test'
import assert from 'node:assert/strict'

import {
  RazorpayProviderAdapter,
  hmacSha256Hex,
  timingSafeEqualHex,
} from '../functions/_shared/paymentProviders.ts'
import { createPaymentCheckoutHandler } from '../functions/payment-checkout/handler.ts'
import { createPaymentWebhookHandler } from '../functions/payment-webhook/handler.ts'

function makeEnv(values: Record<string, string | undefined>) {
  return (key: string) => values[key]
}

test('RazorpayProviderAdapter verifies HMAC-SHA256 checkout and raw-body webhook signatures safely', async () => {
  const adapter = new RazorpayProviderAdapter(
    makeEnv({
      RAZORPAY_KEY_ID: 'rzp_test_123456',
      RAZORPAY_KEY_SECRET: 'secret_key_xyz',
      RAZORPAY_WEBHOOK_SECRET: 'whsec_test_abc',
    }),
  )
  assert.equal(adapter.isConfigured(), true)
  assert.equal(adapter.isWebhookConfigured(), true)

  const validCheckoutSig = await hmacSha256Hex('secret_key_xyz', 'order_rzp_1|pay_rzp_1')
  assert.equal(
    await adapter.verifyCheckoutSignature({
      providerOrderId: 'order_rzp_1',
      providerPaymentId: 'pay_rzp_1',
      signature: validCheckoutSig,
    }),
    true,
  )
  assert.equal(
    await adapter.verifyCheckoutSignature({
      providerOrderId: 'order_rzp_1',
      providerPaymentId: 'pay_rzp_2',
      signature: validCheckoutSig,
    }),
    false,
  )

  const rawWebhook = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1' } } } })
  const validWhSig = await hmacSha256Hex('whsec_test_abc', rawWebhook)
  assert.equal(await adapter.verifyWebhookSignature({ rawBody: rawWebhook, signature: validWhSig }), true)
  assert.equal(await adapter.verifyWebhookSignature({ rawBody: rawWebhook + ' ', signature: validWhSig }), false)
  assert.equal(timingSafeEqualHex('abc', 'abcd'), false)
})

test('payment-checkout handler blocks unauthorized callers, returns honest 503 unconfigured, and double-verifies payments', async () => {
  const envBase = {
    SUPABASE_URL: 'https://proj.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'srv_key',
    PAYMENTS_ENABLED: 'true',
  }

  const disabledHandler = createPaymentCheckoutHandler({
    env: makeEnv({ SUPABASE_URL: 'https://proj.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'srv_key' }),
    verifyAuth: async () => ({ id: 'user-1', jwt: 'jwt', apikey: 'anon' }),
  })
  const disabledRes = await disabledHandler(
    new Request('https://fn.local/payment-checkout', {
      method: 'POST',
      body: JSON.stringify({ action: 'create_order', orderId: '11111111-1111-4111-8111-111111111111' }),
    }),
  )
  assert.equal(disabledRes.status, 503)
  assert.equal(((await disabledRes.json()) as { error: string }).error, 'payments_disabled')

  const unauthHandler = createPaymentCheckoutHandler({
    env: makeEnv(envBase),
    verifyAuth: async () => null,
  })
  const unauthRes = await unauthHandler(
    new Request('https://fn.local/payment-checkout', {
      method: 'POST',
      body: JSON.stringify({ action: 'create_order', orderId: '11111111-1111-4111-8111-111111111111' }),
    }),
  )
  assert.equal(unauthRes.status, 401)

  const unconfHandler = createPaymentCheckoutHandler({
    env: makeEnv(envBase),
    verifyAuth: async () => ({ id: 'user-1', jwt: 'jwt', apikey: 'anon' }),
    fetcher: (async () =>
      new Response(
        JSON.stringify([
          {
            id: '11111111-1111-4111-8111-111111111111',
            order_number: 'ORD-1',
            payer_user_id: 'user-1',
            organization_id: 'org-1',
            order_kind: 'subscription',
            target_id: 'org-1',
            provider: 'razorpay',
            provider_order_id: null,
            amount_minor: 99900,
            currency: 'INR',
            status: 'created',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          },
        ]),
        { status: 200 },
      )) as typeof fetch,
  })
  const unconfRes = await unconfHandler(
    new Request('https://fn.local/payment-checkout', {
      method: 'POST',
      body: JSON.stringify({ action: 'create_order', orderId: '11111111-1111-4111-8111-111111111111' }),
    }),
  )
  assert.equal(unconfRes.status, 503)
  const unconfJson = (await unconfRes.json()) as { error: string; requiredEnvVars: string[] }
  assert.equal(unconfJson.error, 'provider_not_configured')
  assert.ok(unconfJson.requiredEnvVars.includes('RAZORPAY_WEBHOOK_SECRET'))

  const keySecret = 'rzp_sec_123'
  const verifyHandler = createPaymentCheckoutHandler({
    env: makeEnv({ ...envBase, RAZORPAY_KEY_ID: 'rzp_test_1', RAZORPAY_KEY_SECRET: keySecret }),
    verifyAuth: async () => ({ id: 'user-1', jwt: 'jwt', apikey: 'anon' }),
    fetcher: (async () =>
      new Response(
        JSON.stringify([
          {
            id: '11111111-1111-4111-8111-111111111111',
            order_number: 'ORD-1',
            payer_user_id: 'user-1',
            provider_order_id: 'order_rzp_99',
            amount_minor: 99900,
            currency: 'INR',
            status: 'pending',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          },
        ]),
        { status: 200 },
      )) as typeof fetch,
  })
  const badSigRes = await verifyHandler(
    new Request('https://fn.local/payment-checkout', {
      method: 'POST',
      body: JSON.stringify({
        action: 'verify_payment',
        orderId: '11111111-1111-4111-8111-111111111111',
        providerOrderId: 'order_rzp_99',
        providerPaymentId: 'pay_rzp_99',
        signature: 'forged_sig',
      }),
    }),
  )
  assert.equal(badSigRes.status, 401)

  const validSig = await hmacSha256Hex(keySecret, 'order_rzp_99|pay_rzp_99')
  const mismatchHandler = createPaymentCheckoutHandler({
    env: makeEnv({ ...envBase, RAZORPAY_KEY_ID: 'rzp_test_1', RAZORPAY_KEY_SECRET: keySecret }),
    verifyAuth: async () => ({ id: 'user-1', jwt: 'jwt', apikey: 'anon' }),
    fetcher: (async (url: RequestInfo | URL) => {
      const s = String(url)
      if (s.includes('payment_orders')) {
        return new Response(
          JSON.stringify([
            {
              id: '11111111-1111-4111-8111-111111111111',
              order_number: 'ORD-1',
              payer_user_id: 'user-1',
              provider_order_id: 'order_rzp_99',
              amount_minor: 99900,
              currency: 'INR',
              status: 'pending',
              expires_at: new Date(Date.now() + 600_000).toISOString(),
            },
          ]),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ id: 'pay_rzp_99', order_id: 'order_rzp_99', status: 'captured', amount: 100 }),
        { status: 200 },
      )
    }) as typeof fetch,
  })
  const mismatchRes = await mismatchHandler(
    new Request('https://fn.local/payment-checkout', {
      method: 'POST',
      body: JSON.stringify({
        action: 'verify_payment',
        orderId: '11111111-1111-4111-8111-111111111111',
        providerOrderId: 'order_rzp_99',
        providerPaymentId: 'pay_rzp_99',
        signature: validSig,
      }),
    }),
  )
  assert.equal(mismatchRes.status, 409)
})

test('payment-webhook handler rejects invalid HMAC signature and records verified webhooks idempotently', async () => {
  const rpcCalls: unknown[] = []
  const handler = createPaymentWebhookHandler({
    env: makeEnv({
      SUPABASE_URL: 'https://proj.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'srv_key',
      RAZORPAY_WEBHOOK_SECRET: 'wh_secret_123',
    }),
    fetcher: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      rpcCalls.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({ applied: true }), { status: 200 })
    }) as typeof fetch,
  })

  const body = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_1', order_id: 'order_1', amount: 49900 } } },
  })

  const badRes = await handler(
    new Request('https://fn.local/payment-webhook', {
      method: 'POST',
      headers: { 'x-razorpay-signature': '0000' },
      body,
    }),
  )
  assert.equal(badRes.status, 401)
  assert.equal((rpcCalls[0] as { p_signature_verified: boolean }).p_signature_verified, false)

  const goodSig = await hmacSha256Hex('wh_secret_123', body)
  const goodRes = await handler(
    new Request('https://fn.local/payment-webhook', {
      method: 'POST',
      headers: { 'x-razorpay-signature': goodSig, 'x-razorpay-event-id': 'evt_1' },
      body,
    }),
  )
  assert.equal(goodRes.status, 200)
  assert.equal((rpcCalls[1] as { p_signature_verified: boolean }).p_signature_verified, true)
  assert.equal((rpcCalls[1] as { p_event_id: string }).p_event_id, 'evt_1')
})
