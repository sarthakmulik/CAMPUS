import {
  getServiceDbContext,
  serviceRpc,
} from '../_shared/callDb.ts'
import {
  type EnvReader,
  handlePreflight,
  jsonResponse,
} from '../_shared/mediaSecurity.ts'
import {
  type PaymentProviderAdapter,
  createPaymentProviderAdapter,
} from '../_shared/paymentProviders.ts'

export type PaymentWebhookDeps = {
  env: EnvReader
  fetcher?: typeof fetch
  adapterFactory?: (env: EnvReader, fetcher: typeof fetch) => PaymentProviderAdapter
}

type RazorpayWebhookBody = {
  event?: string
  payload?: {
    payment?: {
      entity?: {
        id?: string
        order_id?: string
        amount?: number
      }
    }
    order?: {
      entity?: {
        id?: string
        amount_paid?: number
      }
    }
    refund?: {
      entity?: {
        id?: string
        payment_id?: string
        amount?: number
      }
    }
    dispute?: {
      entity?: {
        id?: string
        payment_id?: string
        amount?: number
      }
    }
  }
}

export function createPaymentWebhookHandler(deps: PaymentWebhookDeps) {
  const fetcher = deps.fetcher ?? fetch
  const makeAdapter = deps.adapterFactory ?? createPaymentProviderAdapter

  return async function handlePaymentWebhook(req: Request): Promise<Response> {
    const preflight = handlePreflight(req, deps.env)
    if (preflight) return preflight

    const db = getServiceDbContext(deps.env, fetcher)
    if (!db) {
      return jsonResponse(503, { error: 'server_misconfigured' }, deps.env)
    }

    const adapter = makeAdapter(deps.env, fetcher)
    if (!adapter.isWebhookConfigured()) {
      return jsonResponse(503, { error: 'webhook_secret_not_configured' }, deps.env)
    }

    const rawBody = await req.text()
    if (!rawBody || rawBody.length > 256 * 1024) {
      return jsonResponse(400, { error: 'invalid_payload_size' }, deps.env)
    }

    const signature = req.headers.get('x-razorpay-signature')
    const sigOk = await adapter.verifyWebhookSignature({ rawBody, signature })

    let payload: RazorpayWebhookBody
    try {
      payload = JSON.parse(rawBody) as RazorpayWebhookBody
    } catch {
      return jsonResponse(400, { error: 'invalid_json' }, deps.env)
    }

    const eventType = typeof payload.event === 'string' ? payload.event : 'unknown'
    const paymentEntity = payload.payload?.payment?.entity
    const orderEntity = payload.payload?.order?.entity
    const refundEntity = payload.payload?.refund?.entity
    const disputeEntity = payload.payload?.dispute?.entity
    const providerOrderId = paymentEntity?.order_id ?? orderEntity?.id ?? null
    const providerPaymentId =
      paymentEntity?.id ?? refundEntity?.payment_id ?? disputeEntity?.payment_id ?? null
    const amountMinor =
      paymentEntity?.amount ?? orderEntity?.amount_paid ?? refundEntity?.amount ?? disputeEntity?.amount ?? null
    const headerEventId = req.headers.get('x-razorpay-event-id')
    const eventId =
      headerEventId?.trim()
      || `${eventType}:${providerOrderId ?? refundEntity?.id ?? disputeEntity?.id ?? 'none'}:${providerPaymentId ?? 'none'}`

    const result = await serviceRpc<Record<string, unknown>>(
      db,
      'service_process_payment_webhook',
      {
        p_provider: adapter.providerName,
        p_event_id: eventId,
        p_event_type: eventType,
        p_provider_order_id: providerOrderId,
        p_provider_payment_id: providerPaymentId,
        p_amount_minor: amountMinor,
        p_signature_verified: sigOk,
        p_payload: payload,
      },
    )

    if (!sigOk) {
      return jsonResponse(401, { error: 'invalid_webhook_signature', result: result.data }, deps.env)
    }

    if (!result.ok) {
      return jsonResponse(500, { error: 'webhook_processing_failed' }, deps.env)
    }

    return jsonResponse(200, { ok: true, result: result.data }, deps.env)
  }
}
