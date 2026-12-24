import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  CheckCircle2,
  CreditCard,
  FileText,
  Loader2,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from 'lucide-react'
import { friendlyMessage } from '../../lib/db'
import {
  cancelOrgSubscription,
  fetchOrgEntitlements,
  fetchOrgInvoices,
  fetchOrgLedgerEntries,
  fetchOrgPaymentOrders,
  fetchOrgRefunds,
  fetchSubscriptionPlans,
  formatMinorInr,
  isPaymentsEnabled,
  requestPaymentRefund,
  startSubscriptionOrder,
  type BillingCycle,
  type BillingInvoiceRecord,
  type FinancialLedgerEntry,
  type OrgEntitlementsPayload,
  type PaymentOrderRecord,
  type PaymentRefundRecord,
  type SubscriptionPlan,
  type SubscriptionPlanId,
} from '../../lib/monetization'
import { canManageOrg, type Organization } from '../../lib/organizations'
import { PaymentCheckoutSheet } from './PaymentCheckoutSheet'

export type OrgBillingPanelProps = {
  organization: Organization
  notify: (message: string) => void
}

export function OrgBillingPanel({ organization, notify }: OrgBillingPanelProps) {
  const isAdmin = canManageOrg(organization.my_role)
  const paymentsOn = isPaymentsEnabled()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [cycle, setCycle] = useState<BillingCycle>('monthly')
  const [plans, setPlans] = useState<SubscriptionPlan[]>([])
  const [entitlements, setEntitlements] = useState<OrgEntitlementsPayload | null>(null)
  const [orders, setOrders] = useState<PaymentOrderRecord[]>([])
  const [invoices, setInvoices] = useState<BillingInvoiceRecord[]>([])
  const [ledger, setLedger] = useState<FinancialLedgerEntry[]>([])
  const [refunds, setRefunds] = useState<PaymentRefundRecord[]>([])

  const [busyPlan, setBusyPlan] = useState<string | null>(null)
  const [checkoutOrder, setCheckoutOrder] = useState<PaymentOrderRecord | null>(null)
  const [refundTargetOrder, setRefundTargetOrder] = useState<string | null>(null)
  const [refundReason, setRefundReason] = useState('')
  const [requestingRefund, setRequestingRefund] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [planRows, ent] = await Promise.all([
        fetchSubscriptionPlans(),
        fetchOrgEntitlements(organization.id),
      ])
      setPlans(planRows)
      setEntitlements(ent)
      if (isAdmin) {
        const [ords, invs, led, refs] = await Promise.all([
          fetchOrgPaymentOrders(organization.id),
          fetchOrgInvoices(organization.id),
          fetchOrgLedgerEntries(organization.id),
          fetchOrgRefunds(organization.id),
        ])
        setOrders(ords)
        setInvoices(invs)
        setLedger(led)
        setRefunds(refs)
      }
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setLoading(false)
    }
  }, [organization.id, isAdmin])

  useEffect(() => {
    void load()
  }, [load])

  const handleSelectPlan = async (planId: SubscriptionPlanId) => {
    setBusyPlan(planId)
    try {
      const ord = await startSubscriptionOrder(organization.id, planId, cycle)
      if (ord.status === 'captured') {
        notify('Subscription switched to Campus Free.')
        await load()
      } else {
        setCheckoutOrder(ord)
      }
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setBusyPlan(null)
    }
  }

  const handleCancelSub = async () => {
    try {
      await cancelOrgSubscription(organization.id)
      notify('Auto-renewal cancelled at end of billing period.')
      await load()
    } catch (err) {
      notify(friendlyMessage(err))
    }
  }

  const handleRefundSubmit = async (e: FormEvent, paymentOrderId: string) => {
    e.preventDefault()
    setRequestingRefund(true)
    try {
      await requestPaymentRefund({
        paymentOrderId,
        reason: refundReason,
      })
      notify('Refund request submitted for finance review.')
      setRefundTargetOrder(null)
      setRefundReason('')
      await load()
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setRequestingRefund(false)
    }
  }

  if (loading) {
    return (
      <div className="org-empty">
        <Loader2 size={18} className="spin" /> Loading plans & billing...
      </div>
    )
  }

  if (error) {
    return (
      <div className="org-error" role="alert">
        <span>{error}</span>
      </div>
    )
  }

  const effPlan = entitlements?.effective_plan
  const sub = entitlements?.subscription
  const usage = entitlements?.usage

  return (
    <div className="org-panel-stack">
      <div className="org-card">
        <div className="org-section-head">
          <div>
            <h3><CreditCard size={16} /> Subscription & Usage ({organization.name})</h3>
            <p className="org-muted">
              Current plan: <strong>{effPlan?.name || 'Campus Free'}</strong>
              {sub?.status ? ` (${sub.status})` : ''}
              {sub?.cancel_at_period_end ? ' · Cancels at period end' : ''}
            </p>
          </div>
          <div className="org-btn-row">
            {isAdmin && sub && sub.plan_id !== 'free' && !sub.cancel_at_period_end && (
              <button type="button" className="org-btn-secondary" onClick={() => void handleCancelSub()}>
                Cancel Renewal
              </button>
            )}
            <button type="button" className="org-btn-secondary" onClick={() => void load()}>
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>

        {usage && effPlan && (
          <div className="careers-kpi-grid">
            <div className="org-meta-tile">
              <small>Active Jobs</small>
              <b>{usage.active_jobs} / {effPlan.max_active_jobs}</b>
            </div>
            <div className="org-meta-tile">
              <small>Active Official Events</small>
              <b>{usage.active_events} / {effPlan.max_active_events}</b>
            </div>
            <div className="org-meta-tile">
              <small>Team Collaborators</small>
              <b>{usage.team_members} / {effPlan.max_team_members}</b>
            </div>
          </div>
        )}
      </div>

      {/* Plan comparison */}
      {!paymentsOn && (
        <div className="org-card" role="status">
          <p className="org-muted">
            Paid plans, online payments, commissions, and settlements are disabled for the initial CAMPUS release. Free organization tools remain active.
          </p>
        </div>
      )}
      <div className="org-card careers-editor-form">
        <div className="org-section-head">
          <h4><Sparkles size={15} /> Compare Organization Plans</h4>
          <div className="org-btn-row">
            <button
              type="button"
              className={`org-tab ${cycle === 'monthly' ? 'active' : ''}`}
              onClick={() => setCycle('monthly')}
            >
              Monthly
            </button>
            <button
              type="button"
              className={`org-tab ${cycle === 'annual' ? 'active' : ''}`}
              onClick={() => setCycle('annual')}
            >
              Annual
            </button>
          </div>
        </div>

        <div className="careers-featured-grid">
          {plans.map(plan => {
            const price = cycle === 'annual' ? plan.annual_price_minor : plan.monthly_price_minor
            const isCurrent = effPlan?.id === plan.id
            return (
              <article key={plan.id} className="org-meta-tile careers-drive-tile">
                <div className="careers-org-name-row">
                  <strong>{plan.name}</strong>
                  {isCurrent && <span className="careers-pill careers-pill--success">Current</span>}
                </div>
                <p className="org-muted">{plan.tagline}</p>
                <b>
                  {price === 0
                    ? 'Free'
                    : `${formatMinorInr(price)} / ${cycle === 'annual' ? 'year' : 'month'}`}
                </b>
                <ul className="careers-plan-list">
                  {(Array.isArray(plan.features) ? plan.features : []).map((f, idx) => (
                    <li key={idx}><CheckCircle2 size={12} /> {f}</li>
                  ))}
                </ul>
                {isAdmin && (
                  <button
                    type="button"
                    className={isCurrent ? 'org-btn-secondary' : 'org-btn-primary'}
                    disabled={busyPlan === plan.id || isCurrent || (price > 0 && !paymentsOn)}
                    onClick={() => void handleSelectPlan(plan.id)}
                  >
                    {busyPlan === plan.id
                      ? 'Preparing...'
                      : isCurrent
                        ? 'Active Plan'
                        : price === 0
                          ? 'Switch to Free'
                          : !paymentsOn
                            ? 'Disabled in Pilot'
                            : `Upgrade (${formatMinorInr(price)})`}
                  </button>
                )}
              </article>
            )
          })}
        </div>
      </div>

      {/* Private Billing Orders, Invoices & Ledger (Admin/Owner Only) */}
      {isAdmin && (
        <>
          <div className="org-card careers-editor-form">
            <h4><FileText size={15} /> Billing Orders & Invoices ({invoices.length} invoices)</h4>
            {orders.length === 0 ? (
              <p className="org-muted">No billing transactions yet.</p>
            ) : (
              <div className="org-list">
                {orders.map(ord => (
                  <div key={ord.id} className="org-list-row careers-placement-app">
                    <div>
                      <strong>{ord.order_number}</strong>
                      <span className="careers-pill" style={{ marginLeft: 6 }}>{ord.status}</span>
                      <p className="org-muted">
                        {(ord.metadata?.line_summary as string) || ord.order_kind} • {formatMinorInr(ord.amount_minor)}
                      </p>
                    </div>
                    <div className="org-btn-row">
                      {paymentsOn && ['created', 'pending'].includes(ord.status) && ord.amount_minor > 0 && (
                        <button
                          type="button"
                          className="org-btn-primary"
                          onClick={() => setCheckoutOrder(ord)}
                        >
                          Pay Now
                        </button>
                      )}
                      {paymentsOn && ord.status === 'captured' && ord.amount_minor > 0 && (
                        <button
                          type="button"
                          className="org-btn-secondary"
                          onClick={() => setRefundTargetOrder(ord.id)}
                        >
                          <RotateCcw size={13} /> Request Refund
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {refundTargetOrder && (
              <form className="careers-subcard" onSubmit={e => void handleRefundSubmit(e, refundTargetOrder)}>
                <h4>Request Refund</h4>
                <input
                  type="text"
                  required
                  minLength={3}
                  maxLength={500}
                  value={refundReason}
                  onChange={e => setRefundReason(e.target.value)}
                  placeholder="Describe refund reason..."
                />
                <div className="org-btn-row">
                  <button type="submit" className="org-btn-primary" disabled={requestingRefund}>
                    Submit Request
                  </button>
                  <button type="button" className="org-btn-secondary" onClick={() => setRefundTargetOrder(null)}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {invoices.length > 0 && (
              <div className="careers-subcard">
                <h4>Paid Invoices</h4>
                {invoices.map(inv => (
                  <div key={inv.id} className="careers-dept-row">
                    <span>{inv.invoice_number} — {inv.line_summary}</span>
                    <strong>{formatMinorInr(inv.total_minor)} ({inv.status})</strong>
                  </div>
                ))}
              </div>
            )}

            {refunds.length > 0 && (
              <div className="careers-subcard">
                <h4>Refund Requests</h4>
                {refunds.map(ref => (
                  <div key={ref.id} className="careers-dept-row">
                    <span>{ref.reason}</span>
                    <strong>{formatMinorInr(ref.amount_minor)} ({ref.status})</strong>
                  </div>
                ))}
              </div>
            )}

            {ledger.length > 0 && (
              <div className="careers-subcard">
                <h4>Financial Settlement Ledger</h4>
                {ledger.map(entry => (
                  <div key={entry.id} className="careers-dept-row">
                    <span>{entry.entry_kind} ({entry.stream_key}) • Ref {entry.transaction_ref}</span>
                    <strong>
                      Gross {formatMinorInr(entry.gross_amount_minor)} • Net {formatMinorInr(entry.net_settlement_minor)} ({entry.settlement_status})
                    </strong>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {paymentsOn && (
        <PaymentCheckoutSheet
          order={checkoutOrder}
          title="Organization Plan Checkout"
          onClose={() => setCheckoutOrder(null)}
          onVerified={() => {
            setCheckoutOrder(null)
            void load()
          }}
          notify={notify}
        />
      )}
    </div>
  )
}
