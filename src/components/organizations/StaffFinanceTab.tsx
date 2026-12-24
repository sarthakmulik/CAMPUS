import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  Check,
  CreditCard,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react'
import { friendlyMessage } from '../../lib/db'
import {
  fetchCommissionRules,
  fetchStaffFinanceOverview,
  formatMinorInr,
  isPaymentsEnabled,
  issueRefundViaEdge,
  rejectPaymentRefund,
  reviewOpportunityPromotion,
  updateCommissionRule,
  type CommissionRule,
  type StaffFinanceOverview,
} from '../../lib/monetization'

export type StaffFinanceTabProps = {
  flash: (msg: string) => void
  bump: () => void
}

export function StaffFinanceTab({ flash, bump }: StaffFinanceTabProps) {
  const paymentsOn = isPaymentsEnabled()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [overview, setOverview] = useState<StaffFinanceOverview | null>(null)
  const [rules, setRules] = useState<CommissionRule[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const [editingRule, setEditingRule] = useState<CommissionRule | null>(null)
  const [commBps, setCommBps] = useState(500)
  const [feeBps, setFeeBps] = useState(200)
  const [baseRupees, setBaseRupees] = useState(499)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [ov, r] = await Promise.all([
        fetchStaffFinanceOverview(),
        fetchCommissionRules(),
      ])
      setOverview(ov)
      setRules(r)
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const filteredOrders = useMemo(() => {
    if (!overview?.orders) return []
    const q = searchQuery.trim().toLowerCase()
    if (!q) return overview.orders
    return overview.orders.filter(
      o =>
        o.order_number.toLowerCase().includes(q)
        || o.order_kind.toLowerCase().includes(q)
        || o.status.toLowerCase().includes(q)
        || (o.provider_order_id ?? '').toLowerCase().includes(q)
        || (o.provider_payment_id ?? '').toLowerCase().includes(q),
    )
  }, [overview, searchQuery])

  const handlePromoReview = async (id: string, approve: boolean) => {
    setBusyId(id)
    try {
      await reviewOpportunityPromotion(id, approve)
      flash(approve ? 'Job promotion approved & activated.' : 'Job promotion rejected.')
      await load()
      bump()
    } catch (err) {
      flash(friendlyMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleApproveRefund = async (refundId: string) => {
    setBusyId(refundId)
    try {
      await issueRefundViaEdge(refundId)
      flash('Refund processed with payment provider.')
      await load()
      bump()
    } catch (err) {
      flash(friendlyMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleRejectRefund = async (refundId: string) => {
    setBusyId(refundId)
    try {
      await rejectPaymentRefund(refundId, 'Declined by CAMPUS Finance')
      flash('Refund request declined.')
      await load()
      bump()
    } catch (err) {
      flash(friendlyMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleSaveRule = async (e: FormEvent) => {
    e.preventDefault()
    if (!editingRule) return
    setBusyId(editingRule.stream_key)
    try {
      await updateCommissionRule({
        streamKey: editingRule.stream_key,
        commissionBps: commBps,
        providerFeeBps: feeBps,
        fixedFeeMinor: editingRule.fixed_fee_minor,
        baseUnitPriceMinor: Math.max(0, Math.round(baseRupees * 100)),
      })
      flash(`Updated commission rule for ${editingRule.display_name}.`)
      setEditingRule(null)
      await load()
      bump()
    } catch (err) {
      flash(friendlyMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  if (loading) {
    return (
      <div className="staff-empty">
        <Loader2 size={18} className="staff-spin" /> Loading financial console...
      </div>
    )
  }

  if (error) {
    return (
      <div className="staff-error" role="alert">
        <span>{error}</span>
      </div>
    )
  }

  const pendingPromos = overview?.promotions.filter(p => p.status === 'pending_review') ?? []
  const openRefunds = overview?.refunds.filter(r => ['requested', 'failed'].includes(r.status)) ?? []
  const failedOrders = overview?.orders.filter(o => o.status === 'failed') ?? []

  return (
    <div className="org-panel-stack">
      <div className="org-card">
        <div className="org-section-head">
          <div>
            <h3><CreditCard size={16} /> Financial Administration & Billing</h3>
            <p className="org-muted">
              {paymentsOn
                ? 'Audited platform ledger, refund queue, promotion moderation, and commission configuration.'
                : 'Read-only view: online payment collection, seller settlements, commissions, and provider refunds are disabled for the initial release.'}
            </p>
          </div>
          <button type="button" className="org-btn-secondary" onClick={() => void load()}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>

        <div className="careers-kpi-grid">
          <div className="org-meta-tile">
            <small>Recent Orders</small>
            <b>{overview?.orders.length ?? 0}</b>
          </div>
          <div className="org-meta-tile">
            <small>Open Refund Queue</small>
            <b>{openRefunds.length}</b>
          </div>
          <div className="org-meta-tile">
            <small>Promotions Awaiting Review</small>
            <b>{pendingPromos.length}</b>
          </div>
          <div className="org-meta-tile">
            <small>Payment Failures</small>
            <b>{failedOrders.length}</b>
          </div>
          <div className="org-meta-tile">
            <small>Org Subscriptions</small>
            <b>{overview?.subscriptions.length ?? 0}</b>
          </div>
        </div>
      </div>

      {/* Promotion Review Queue */}
      <div className="org-card careers-editor-form">
        <h4><Sparkles size={15} /> Promoted Listings Review Queue ({pendingPromos.length})</h4>
        {pendingPromos.length === 0 ? (
          <p className="org-muted">No paid promotions pending review.</p>
        ) : (
          <div className="org-list">
            {pendingPromos.map(p => (
              <div key={p.id} className="org-list-row careers-placement-app">
                <div>
                  <strong>{p.opportunity_title || p.opportunity_id}</strong>
                  <p className="org-muted">
                    {p.organization_name} • {p.placement_type} ({p.duration_days}d) • {formatMinorInr(p.amount_minor)}
                  </p>
                </div>
                <div className="org-btn-row">
                  <button
                    type="button"
                    className="org-btn-primary"
                    disabled={!paymentsOn || busyId === p.id}
                    onClick={() => void handlePromoReview(p.id, true)}
                  >
                    <Check size={13} /> Approve
                  </button>
                  <button
                    type="button"
                    className="org-btn-danger"
                    disabled={!paymentsOn || busyId === p.id}
                    onClick={() => void handlePromoReview(p.id, false)}
                  >
                    <X size={13} /> Reject
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Refund Queue */}
      <div className="org-card careers-editor-form">
        <h4><RotateCcw size={15} /> Refund & Failure Queue ({openRefunds.length})</h4>
        {openRefunds.length === 0 ? (
          <p className="org-muted">No refund requests waiting for action.</p>
        ) : (
          <div className="org-list">
            {openRefunds.map(r => (
              <div key={r.id} className="org-list-row careers-placement-app">
                <div>
                  <strong>{formatMinorInr(r.amount_minor)} ({r.refund_type}) — {r.status}</strong>
                  <p className="org-muted">{r.reason}</p>
                  {r.failure_reason && <small className="org-muted">Last error: {r.failure_reason}</small>}
                </div>
                <div className="org-btn-row">
                  <button
                    type="button"
                    className="org-btn-primary"
                    disabled={!paymentsOn || busyId === r.id}
                    onClick={() => void handleApproveRefund(r.id)}
                  >
                    Issue via Provider
                  </button>
                  <button
                    type="button"
                    className="org-btn-danger"
                    disabled={!paymentsOn || busyId === r.id}
                    onClick={() => void handleRejectRefund(r.id)}
                  >
                    Reject
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Commission Configuration */}
      <div className="org-card careers-editor-form">
        <h4><SlidersHorizontal size={15} /> Commission & Pricing Configuration</h4>
        {rules.map(rule => (
          <div key={rule.stream_key} className="org-list-row careers-placement-app">
            <div>
              <strong>{rule.display_name}</strong>
              <p className="org-muted">
                Platform {(rule.commission_bps / 100).toFixed(2)}% • Provider {(rule.provider_fee_bps / 100).toFixed(2)}%
                {rule.base_unit_price_minor > 0 ? ` • Base ${formatMinorInr(rule.base_unit_price_minor)}` : ''}
              </p>
            </div>
            <button
              type="button"
              className="org-btn-secondary"
              disabled={!paymentsOn}
              onClick={() => {
                setEditingRule(rule)
                setCommBps(rule.commission_bps)
                setFeeBps(rule.provider_fee_bps)
                setBaseRupees(Math.round(rule.base_unit_price_minor / 100))
              }}
            >
              Configure
            </button>
          </div>
        ))}

        {editingRule && (
          <form className="careers-subcard" onSubmit={handleSaveRule}>
            <h4>Edit {editingRule.display_name}</h4>
            <div className="org-form-grid">
              <label className="careers-field">
                <span>Platform Commission (bps, 100 = 1%)</span>
                <input type="number" min={0} max={5000} value={commBps} onChange={e => setCommBps(Number(e.target.value))} />
              </label>
              <label className="careers-field">
                <span>Provider Fee (bps)</span>
                <input type="number" min={0} max={1500} value={feeBps} onChange={e => setFeeBps(Number(e.target.value))} />
              </label>
              <label className="careers-field">
                <span>Base Unit Price (INR)</span>
                <input type="number" min={0} value={baseRupees} onChange={e => setBaseRupees(Number(e.target.value))} />
              </label>
            </div>
            <div className="org-btn-row">
              <button type="submit" className="org-btn-primary" disabled={busyId === editingRule.stream_key}>
                Save Rule
              </button>
              <button type="button" className="org-btn-secondary" onClick={() => setEditingRule(null)}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Transaction Search */}
      <div className="org-card careers-editor-form">
        <div className="org-section-head">
          <h4>Transaction Search ({filteredOrders.length})</h4>
          <div className="careers-search-wrap" style={{ maxWidth: 320 }}>
            <Search size={14} />
            <input
              type="search"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="Search order #, kind, or status..."
              aria-label="Search payment orders"
            />
          </div>
        </div>
        <div className="org-list">
          {filteredOrders.slice(0, 25).map(o => (
            <div key={o.id} className="careers-dept-row">
              <span>{o.order_number} • {o.order_kind} ({o.status})</span>
              <strong>{formatMinorInr(o.amount_minor)}</strong>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
