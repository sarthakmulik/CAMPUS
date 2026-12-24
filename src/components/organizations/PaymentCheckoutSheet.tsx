import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  CreditCard,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react'
import { friendlyMessage } from '../../lib/db'
import { useOverlayBackGuard } from '../../lib/navHistory'
import {
  createProviderCheckoutSession,
  formatMinorInr,
  isPaymentsEnabled,
  verifyProviderCheckoutPayment,
  type PaymentOrderRecord,
  type ProviderCheckoutResponse,
} from '../../lib/monetization'

declare global {
  interface Window {
    Razorpay?: new (options: {
      key: string
      amount: number
      currency: string
      name: string
      description: string
      order_id: string
      handler: (resp: {
        razorpay_order_id: string
        razorpay_payment_id: string
        razorpay_signature: string
      }) => void
      modal?: { ondismiss?: () => void }
    }) => { open: () => void }
  }
}

export type PaymentCheckoutSheetProps = {
  order: PaymentOrderRecord | null
  title?: string
  onClose: () => void
  onVerified: () => void
  notify: (message: string) => void
}

function loadRazorpayScript(): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false)
  if (window.Razorpay) return Promise.resolve(true)
  return new Promise(resolve => {
    const script = document.createElement('script')
    script.src = 'https://checkout.razorpay.com/v1/checkout.js'
    script.async = true
    script.onload = () => resolve(Boolean(window.Razorpay))
    script.onerror = () => resolve(false)
    document.body.appendChild(script)
  })
}

export function PaymentCheckoutSheet({
  order,
  title = 'Complete Payment',
  onClose,
  onVerified,
  notify,
}: PaymentCheckoutSheetProps) {
  const [phase, setPhase] = useState<
    'initializing' | 'ready' | 'verifying' | 'verified' | 'unconfigured' | 'error'
  >('initializing')
  const [session, setSession] = useState<ProviderCheckoutResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const onVerifiedRef = useRef(onVerified)
  onVerifiedRef.current = onVerified

  useOverlayBackGuard(Boolean(order), () => {
    if (phase === 'verifying') return false
    onClose()
    return true
  })

  const orderId = order?.id ?? null
  const orderAmount = order?.amount_minor ?? null
  const orderStatus = order?.status ?? null

  const paymentsEnabled = isPaymentsEnabled()

  const initCheckout = useCallback(async () => {
    if (!orderId) return
    if (!paymentsEnabled) {
      setPhase('unconfigured')
      setError('Online payments are disabled for the initial CAMPUS release.')
      return
    }
    setPhase('initializing')
    setError(null)
    try {
      if (orderAmount === 0 || orderStatus === 'captured') {
        setPhase('verified')
        return
      }
      const res = await createProviderCheckoutSession(orderId)
      setSession(res)
      if (res.status === 'already_paid') {
        setPhase('verified')
        onVerifiedRef.current()
      } else if (res.status === 'provider_not_configured') {
        setPhase('unconfigured')
      } else {
        setPhase('ready')
      }
    } catch (err) {
      setError(friendlyMessage(err))
      setPhase('error')
    }
  }, [orderId, orderAmount, orderStatus])

  useEffect(() => {
    if (orderId) void initCheckout()
  }, [orderId, initCheckout])

  if (!order) return null

  const lineSummary =
    typeof order.metadata?.line_summary === 'string'
      ? order.metadata.line_summary
      : order.order_number

  const launchRazorpay = async () => {
    if (!paymentsEnabled || !session || session.status !== 'ready' || !session.checkoutKeyId) return
    const loaded = await loadRazorpayScript()
    if (!loaded || !window.Razorpay) {
      setError('Could not load Razorpay Checkout SDK. Check your connection and retry.')
      setPhase('error')
      return
    }
    const rzp = new window.Razorpay({
      key: session.checkoutKeyId,
      amount: session.amountMinor,
      currency: session.currency,
      name: 'CAMPUS',
      description: lineSummary,
      order_id: session.providerOrderId,
      handler: resp => {
        setPhase('verifying')
        void verifyProviderCheckoutPayment({
          orderId: order.id,
          providerOrderId: resp.razorpay_order_id,
          providerPaymentId: resp.razorpay_payment_id,
          signature: resp.razorpay_signature,
        })
          .then(() => {
            setPhase('verified')
            notify('Payment verified and activated.')
            onVerified()
          })
          .catch(err => {
            setError(friendlyMessage(err))
            setPhase('error')
          })
      },
      modal: {
        ondismiss: () => {
          notify('Checkout dismissed before payment completion.')
        },
      },
    })
    rzp.open()
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={title}>
      <div className="org-card careers-checkout-modal">
        <div className="org-section-head">
          <div>
            <h3><CreditCard size={16} /> {title}</h3>
            <small className="org-muted">{order.order_number}</small>
          </div>
          <button
            type="button"
            className="org-btn-secondary"
            onClick={onClose}
            disabled={phase === 'verifying'}
          >
            <X size={14} /> Close
          </button>
        </div>

        <div className="org-meta-tile">
          <small>{lineSummary}</small>
          <b>{formatMinorInr(order.amount_minor)} {order.currency}</b>
        </div>

        {phase === 'initializing' && (
          <div className="org-empty">
            <Loader2 size={18} className="spin" /> Preparing secure server order...
          </div>
        )}

        {phase === 'verifying' && (
          <div className="org-empty">
            <Loader2 size={18} className="spin" /> Verifying payment signature with server...
          </div>
        )}

        {phase === 'verified' && (
          <div className="org-verif-banner verified">
            <CheckCircle2 size={18} />
            <div>
              <strong>Payment Confirmed</strong>
              <p className="org-muted">Your invoice and order entitlement are active.</p>
            </div>
          </div>
        )}

        {phase === 'unconfigured' && session?.status === 'provider_not_configured' && (
          <div className="org-info-banner" role="status">
            <Info size={16} />
            <div>
              <strong>Payment Provider Sandbox / Credentials Required</strong>
              <p className="org-muted">{session.message}</p>
              <small className="org-muted">
                Missing server Edge secrets: {session.requiredEnvVars.join(', ')}
              </small>
            </div>
          </div>
        )}

        {phase === 'error' && (
          <div className="org-error" role="alert">
            <AlertCircle size={15} />
            <span>{error || 'Payment checkout failed.'}</span>
          </div>
        )}

        {phase === 'ready' && session?.status === 'ready' && (
          <div className="careers-editor-form">
            <p className="org-muted">
              <ShieldCheck size={14} /> Order verified by server (`{session.providerOrderId}`).
              Entitlement activates only after signed provider confirmation.
            </p>
            <button type="button" className="org-btn-primary careers-full-btn" onClick={() => void launchRazorpay()}>
              Pay {formatMinorInr(session.amountMinor)} Now
            </button>
          </div>
        )}

        {(phase === 'error' || phase === 'unconfigured') && (
          <div className="org-btn-row">
            <button type="button" className="org-btn-secondary" onClick={() => void initCheckout()}>
              <RefreshCw size={14} /> Retry Server Check
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
