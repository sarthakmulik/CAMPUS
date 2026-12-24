import {
  getServiceDbContext,
  serviceRpc,
  serviceSelect,
} from '../_shared/callDb.ts'
import {
  type AuthVerifier,
  type EnvReader,
  UUID_RE,
  handlePreflight,
  jsonResponse,
  parseJsonBody,
  verifySupabaseCaller,
} from '../_shared/mediaSecurity.ts'
import {
  type PaymentProviderAdapter,
  createPaymentProviderAdapter,
} from '../_shared/paymentProviders.ts'

export type PaymentCheckoutDeps = {
  env: EnvReader
  fetcher?: typeof fetch
  verifyAuth?: AuthVerifier
  adapterFactory?: (env: EnvReader, fetcher: typeof fetch) => PaymentProviderAdapter
}

type PaymentOrderRow = {
  id: string
  order_number: string
  payer_user_id: string
  organization_id: string | null
  order_kind: string
  target_id: string
  provider: string
  provider_order_id: string | null
  provider_payment_id: string | null
  amount_minor: number
  currency: string
  status: string
  expires_at: string
  metadata?: Record<string, unknown>
}

type PaymentRefundRow = {
  id: string
  payment_order_id: string
  organization_id: string | null
  amount_minor: number
  reason: string
  status: string
}

export function createPaymentCheckoutHandler(deps: PaymentCheckoutDeps) {
  const fetcher = deps.fetcher ?? fetch
  const verifyAuth = deps.verifyAuth ?? verifySupabaseCaller
  const makeAdapter = deps.adapterFactory ?? createPaymentProviderAdapter

  return async function handlePaymentCheckout(req: Request): Promise<Response> {
    const preflight = handlePreflight(req, deps.env)
    if (preflight) return preflight

    const caller = await verifyAuth(req, deps.env)
    if (!caller) {
      return jsonResponse(401, { error: 'unauthorized' }, deps.env)
    }

    if ((deps.env('PAYMENTS_ENABLED') ?? '').trim().toLowerCase() !== 'true') {
      return jsonResponse(
        503,
        {
          error: 'payments_disabled',
          message: 'Online payments and settlements are disabled for the initial CAMPUS release.',
        },
        deps.env,
      )
    }

    const db = getServiceDbContext(deps.env, fetcher)
    if (!db) {
      return jsonResponse(503, { error: 'server_misconfigured' }, deps.env)
    }

    const body = await parseJsonBody(req)
    if (!body) {
      return jsonResponse(400, { error: 'invalid_json' }, deps.env)
    }

    const action = typeof body.action === 'string' ? body.action.trim() : ''
    const adapter = makeAdapter(deps.env, fetcher)

    if (action === 'create_order') {
      const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : ''
      if (!UUID_RE.test(orderId)) {
        return jsonResponse(400, { error: 'invalid_order_id' }, deps.env)
      }

      const ordersRes = await serviceSelect<PaymentOrderRow>(
        db,
        `payment_orders?id=eq.${encodeURIComponent(orderId)}`,
      )
      const order = ordersRes.data[0]
      if (!order) {
        return jsonResponse(404, { error: 'order_not_found' }, deps.env)
      }
      if (order.payer_user_id !== caller.id) {
        return jsonResponse(403, { error: 'forbidden' }, deps.env)
      }
      if (order.status === 'captured') {
        return jsonResponse(200, { status: 'already_paid', orderId: order.id }, deps.env)
      }
      if (!['created', 'pending'].includes(order.status)) {
        return jsonResponse(409, { error: `Order cannot be paid in state ${order.status}` }, deps.env)
      }
      if (Date.parse(order.expires_at) < Date.now()) {
        return jsonResponse(409, { error: 'order_expired' }, deps.env)
      }
      if (!adapter.isConfigured()) {
        return jsonResponse(
          503,
          {
            error: 'provider_not_configured',
            provider: adapter.providerName,
            requiredEnvVars: ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'],
            message:
              'Payment provider credentials are not configured on the server yet. Your order intent was recorded safely without charging.',
          },
          deps.env,
        )
      }

      if (order.provider_order_id) {
        return jsonResponse(
          200,
          {
            status: 'ready',
            provider: adapter.providerName,
            orderId: order.id,
            orderNumber: order.order_number,
            providerOrderId: order.provider_order_id,
            amountMinor: order.amount_minor,
            currency: order.currency,
            checkoutKeyId: adapter.publicCheckoutKeyId(),
          },
          deps.env,
        )
      }

      try {
        const created = await adapter.createOrder({
          internalOrderId: order.id,
          orderNumber: order.order_number,
          amountMinor: order.amount_minor,
          currency: order.currency,
          notes: {
            order_kind: order.order_kind,
            organization_id: order.organization_id ?? '',
          },
        })
        const attachRes = await serviceRpc(db, 'service_attach_provider_order', {
          p_order_id: order.id,
          p_provider: created.provider,
          p_provider_order_id: created.providerOrderId,
        })
        if (!attachRes.ok) {
          return jsonResponse(502, { error: 'failed_to_attach_provider_order' }, deps.env)
        }
        return jsonResponse(
          200,
          {
            status: 'ready',
            provider: created.provider,
            orderId: order.id,
            orderNumber: order.order_number,
            providerOrderId: created.providerOrderId,
            amountMinor: order.amount_minor,
            currency: order.currency,
            checkoutKeyId: created.checkoutKeyId,
          },
          deps.env,
        )
      } catch (err) {
        return jsonResponse(
          502,
          { error: err instanceof Error ? err.message : 'provider_order_failed' },
          deps.env,
        )
      }
    }

    if (action === 'verify_payment') {
      const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : ''
      const providerOrderId =
        typeof body.providerOrderId === 'string' ? body.providerOrderId.trim() : ''
      const providerPaymentId =
        typeof body.providerPaymentId === 'string' ? body.providerPaymentId.trim() : ''
      const signature = typeof body.signature === 'string' ? body.signature.trim() : ''

      if (!UUID_RE.test(orderId) || !providerOrderId || !providerPaymentId || !signature) {
        return jsonResponse(400, { error: 'missing_verification_fields' }, deps.env)
      }
      if (!adapter.isConfigured()) {
        return jsonResponse(503, { error: 'provider_not_configured' }, deps.env)
      }

      const ordersRes = await serviceSelect<PaymentOrderRow>(
        db,
        `payment_orders?id=eq.${encodeURIComponent(orderId)}`,
      )
      const order = ordersRes.data[0]
      if (!order) {
        return jsonResponse(404, { error: 'order_not_found' }, deps.env)
      }
      if (order.payer_user_id !== caller.id) {
        return jsonResponse(403, { error: 'forbidden' }, deps.env)
      }
      if (order.provider_order_id !== providerOrderId) {
        return jsonResponse(400, { error: 'provider_order_mismatch' }, deps.env)
      }

      const sigValid = await adapter.verifyCheckoutSignature({
        providerOrderId,
        providerPaymentId,
        signature,
      })
      if (!sigValid) {
        return jsonResponse(401, { error: 'invalid_payment_signature' }, deps.env)
      }

      let remote
      try {
        remote = await adapter.fetchPaymentStatus(providerPaymentId)
      } catch (err) {
        return jsonResponse(
          502,
          { error: err instanceof Error ? err.message : 'provider_verification_failed' },
          deps.env,
        )
      }

      if (
        remote.status !== 'captured'
        || remote.providerOrderId !== providerOrderId
        || remote.amountMinor !== order.amount_minor
      ) {
        return jsonResponse(
          409,
          { error: 'payment_not_captured_or_amount_mismatch', providerStatus: remote.status },
          deps.env,
        )
      }

      const res = await serviceRpc(db, 'service_verify_checkout_payment', {
        p_order_id: order.id,
        p_provider: adapter.providerName,
        p_provider_order_id: providerOrderId,
        p_provider_payment_id: providerPaymentId,
        p_amount_minor: remote.amountMinor,
        p_payload: remote.raw,
      })
      if (!res.ok) {
        return jsonResponse(502, { error: 'settlement_rpc_failed' }, deps.env)
      }
      return jsonResponse(200, { verified: true, settlement: res.data }, deps.env)
    }

    if (action === 'issue_refund') {
      const refundId = typeof body.refundId === 'string' ? body.refundId.trim() : ''
      if (!UUID_RE.test(refundId)) {
        return jsonResponse(400, { error: 'invalid_refund_id' }, deps.env)
      }

      // Check caller staff finance permission via caller JWT against RPC
      const canRefundRes = await fetcher(
        `${db.supabaseUrl}/rest/v1/rpc/can_access_staff_finance`,
        {
          method: 'POST',
          headers: {
            apikey: db.serviceKey,
            Authorization: `Bearer ${caller.jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ p_op: 'finance.refund' }),
        },
      )
      const canRefund = (await canRefundRes.json().catch(() => false)) === true
      if (!canRefundRes.ok || !canRefund) {
        return jsonResponse(403, { error: 'staff_finance_refund_required' }, deps.env)
      }

      if (!adapter.isConfigured()) {
        return jsonResponse(503, { error: 'provider_not_configured' }, deps.env)
      }

      const refundsRes = await serviceSelect<PaymentRefundRow>(
        db,
        `payment_refunds?id=eq.${encodeURIComponent(refundId)}`,
      )
      const refund = refundsRes.data[0]
      if (!refund) {
        return jsonResponse(404, { error: 'refund_not_found' }, deps.env)
      }
      if (!['requested', 'approved', 'failed'].includes(refund.status)) {
        return jsonResponse(409, { error: `Refund already in terminal state ${refund.status}` }, deps.env)
      }

      const ordersRes = await serviceSelect<PaymentOrderRow>(
        db,
        `payment_orders?id=eq.${encodeURIComponent(refund.payment_order_id)}`,
      )
      const order = ordersRes.data[0]
      if (!order?.provider_payment_id) {
        return jsonResponse(409, { error: 'No captured provider payment reference available for refund.' }, deps.env)
      }

      const claimRes = await serviceRpc(db, 'service_claim_refund_processing', {
        p_refund_id: refund.id,
        p_reviewer_uid: caller.id,
      })
      if (!claimRes.ok) {
        const msg =
          claimRes.data && typeof claimRes.data === 'object' && 'message' in claimRes.data
            ? String((claimRes.data as { message?: unknown }).message)
            : 'Refund is already processing or finalized.'
        return jsonResponse(409, { error: msg }, deps.env)
      }

      try {
        const res = await adapter.initiateRefund({
          providerPaymentId: order.provider_payment_id,
          amountMinor: refund.amount_minor,
          reason: refund.reason,
        })
        const updated = await serviceRpc(db, 'service_finalize_refund', {
          p_refund_id: refund.id,
          p_provider_refund_id: res.providerRefundId,
          p_success: res.status !== 'failed',
          p_failure_reason: res.status === 'failed' ? 'Provider reported refund failure' : null,
          p_reviewer_uid: caller.id,
        })
        if (!updated.ok) {
          return jsonResponse(502, { error: 'refund_finalization_rpc_failed' }, deps.env)
        }
        return jsonResponse(200, { refunded: res.status !== 'failed', refund: updated.data }, deps.env)
      } catch (err) {
        await serviceRpc(db, 'service_finalize_refund', {
          p_refund_id: refund.id,
          p_provider_refund_id: null,
          p_success: false,
          p_failure_reason: err instanceof Error ? err.message : 'Refund call failed',
          p_reviewer_uid: caller.id,
        })
        return jsonResponse(
          502,
          { error: err instanceof Error ? err.message : 'provider_refund_failed' },
          deps.env,
        )
      }
    }

    return jsonResponse(400, { error: 'unsupported_action' }, deps.env)
  }
}
