import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  CheckCircle2,
  Loader2,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Ticket,
} from 'lucide-react'
import { friendlyMessage } from '../lib/db'
import {
  checkInEventTicket,
  fetchEventOrganizerTickets,
  fetchEventTicketTypes,
  fetchMyEventTickets,
  formatMinorInr,
  isPaymentsEnabled,
  requestPaymentRefund,
  reserveEventTicketOrder,
  upsertEventTicketType,
  type EventTicketTypeRecord,
  type MyEventTicketRow,
  type PaymentOrderRecord,
  type TicketStatus,
} from '../lib/monetization'
import { QrCodeCard } from './ads/QrCodeCard'
import { PaymentCheckoutSheet } from './organizations/PaymentCheckoutSheet'

export function MyTicketsView({
  signedIn,
  onRequireAuth,
  onOpenEvent,
  notify,
}: {
  signedIn: boolean
  onRequireAuth: () => void
  onOpenEvent: (slug: string) => void
  notify: (msg: string) => void
}) {
  const paymentsOn = isPaymentsEnabled()

  const [loading, setLoading] = useState(true)
  const [tickets, setTickets] = useState<MyEventTicketRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [qrTicketId, setQrTicketId] = useState<string | null>(null)
  const [refundOrderId, setRefundOrderId] = useState<string | null>(null)
  const [refundReason, setRefundReason] = useState('')
  const [busyRefund, setBusyRefund] = useState(false)

  const load = useCallback(async () => {
    if (!signedIn) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      setTickets(await fetchMyEventTickets())
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setLoading(false)
    }
  }, [signedIn])

  useEffect(() => {
    void load()
  }, [load])

  const submitRefund = async (e: FormEvent, orderId: string) => {
    e.preventDefault()
    setBusyRefund(true)
    try {
      await requestPaymentRefund({ paymentOrderId: orderId, reason: refundReason })
      notify('Ticket refund request submitted.')
      setRefundOrderId(null)
      setRefundReason('')
      await load()
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setBusyRefund(false)
    }
  }

  if (!signedIn) {
    return (
      <div className="empty-state">
        <Ticket size={28} />
        <b>Sign in to view your event tickets</b>
        <button type="button" className="primary-button" onClick={onRequireAuth}>
          Sign in
        </button>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="empty-state">
        <Loader2 size={20} className="spin" /> Loading your tickets...
      </div>
    )
  }

  if (error) {
    return (
      <div className="community-error" role="alert">
        <p>{error}</p>
        <button type="button" onClick={() => void load()}><RefreshCw size={14} /> Retry</button>
      </div>
    )
  }

  if (tickets.length === 0) {
    return (
      <div className="empty-state">
        <Ticket size={28} />
        <b>No tickets issued yet</b>
        <span>Tickets you claim or purchase for CAMPUS events appear here with your QR entry pass.</span>
      </div>
    )
  }

  return (
    <div className="org-panel-stack">
      {tickets.map(t => (
        <article key={t.id} className="org-card careers-org-job-card">
          <div className="careers-org-job-top">
            <div>
              <div className="careers-org-name-row">
                <strong>{t.event_title}</strong>
                <span className="careers-pill careers-pill--brand">{t.tier_name}</span>
                <span className={`careers-pill ${t.status === 'valid' ? 'careers-pill--success' : ''}`}>
                  {t.status}
                </span>
              </div>
              <p className="org-muted">
                Code: <code>{t.ticket_code}</code> •{' '}
                {t.price_minor === 0 ? 'Free' : formatMinorInr(t.price_minor)}
                {t.venue ? ` • ${t.venue}` : ''}
              </p>
            </div>
            <div className="org-btn-row">
              <button
                type="button"
                className="org-btn-secondary"
                onClick={() => onOpenEvent(t.event_slug)}
              >
                Open Event
              </button>
              <button
                type="button"
                className="org-btn-primary"
                onClick={() => setQrTicketId(cur => (cur === t.id ? null : t.id))}
              >
                <QrCode size={14} /> {qrTicketId === t.id ? 'Hide QR Pass' : 'Show QR Pass'}
              </button>
              {paymentsOn && t.status === 'valid' && t.price_minor > 0 && t.payment_order_id && (
                <button
                  type="button"
                  className="org-btn-secondary"
                  onClick={() => setRefundOrderId(t.payment_order_id)}
                >
                  <RotateCcw size={13} /> Request Refund
                </button>
              )}
            </div>
          </div>

          {qrTicketId === t.id && (
            <QrCodeCard
              title={t.event_title}
              subtitle={`${t.tier_name} · ${t.ticket_code}`}
              verified={t.status === 'valid'}
              url={`campus-ticket:${t.event_id}:${t.ticket_code}:${t.qr_token}`}
              badgeLabel="CAMPUS EVENT PASS"
              compact
              flash={notify}
            />
          )}

          {t.payment_order_id && refundOrderId === t.payment_order_id && (
            <form className="careers-subcard" onSubmit={e => void submitRefund(e, t.payment_order_id!)}>
              <h4>Request Ticket Refund</h4>
              <input
                type="text"
                required
                minLength={3}
                maxLength={500}
                value={refundReason}
                onChange={e => setRefundReason(e.target.value)}
                placeholder="Reason for cancellation/refund..."
              />
              <div className="org-btn-row">
                <button type="submit" className="org-btn-primary" disabled={busyRefund}>
                  Submit Request
                </button>
                <button type="button" className="org-btn-secondary" onClick={() => setRefundOrderId(null)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </article>
      ))}
    </div>
  )
}

export function EventTicketingBox({
  eventId,
  canManage,
  signedIn,
  onRequireAuth,
  onPurchased,
  notify,
}: {
  eventId: string
  canManage: boolean
  signedIn: boolean
  onRequireAuth: () => void
  onPurchased: () => void
  notify: (msg: string) => void
}) {
  const paymentsOn = isPaymentsEnabled()
  const [tiers, setTiers] = useState<EventTicketTypeRecord[]>([])
  const [qtyByTier, setQtyByTier] = useState<Record<string, number>>({})
  const [reservingTierId, setReservingTierId] = useState<string | null>(null)
  const [checkoutOrder, setCheckoutOrder] = useState<PaymentOrderRecord | null>(null)

  // Organizer ticket tier creation & QR check-in
  const [tierFormOpen, setTierFormOpen] = useState(false)
  const [tierName, setTierName] = useState('')
  const [tierPriceRupees, setTierPriceRupees] = useState(paymentsOn ? '199' : '0')
  const [tierCapacity, setTierCapacity] = useState('100')
  const [savingTier, setSavingTier] = useState(false)

  const [orgTickets, setOrgTickets] = useState<
    { id: string; ticket_code: string; status: TicketStatus; checked_in_at: string | null; issued_at: string }[]
  >([])
  const [scanCode, setScanCode] = useState('')
  const [checkingIn, setCheckingIn] = useState(false)

  const load = useCallback(async () => {
    const list = await fetchEventTicketTypes(eventId)
    setTiers(list)
    if (canManage) {
      setOrgTickets(await fetchEventOrganizerTickets(eventId))
    }
  }, [eventId, canManage])

  useEffect(() => {
    void load()
  }, [load])

  const handleBuyTier = async (tier: EventTicketTypeRecord) => {
    if (!signedIn) {
      onRequireAuth()
      return
    }
    if (tier.price_minor > 0 && !paymentsOn) {
      notify('Paid event tickets are disabled for the initial CAMPUS release.')
      return
    }
    const qty = Math.max(1, Math.min(tier.max_per_user, qtyByTier[tier.id] ?? 1))
    setReservingTierId(tier.id)
    try {
      const res = await reserveEventTicketOrder(tier.id, qty, { isFreeTier: tier.price_minor === 0 })
      if (res.free_issued) {
        notify('Free ticket(s) issued to My Tickets.')
        await load()
        onPurchased()
      } else if (res.order && paymentsOn) {
        setCheckoutOrder(res.order)
      }
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setReservingTierId(null)
    }
  }

  const handleCreateTier = async (e: FormEvent) => {
    e.preventDefault()
    setSavingTier(true)
    try {
      const pricePaise = paymentsOn ? Math.max(0, Math.round(Number(tierPriceRupees || '0') * 100)) : 0
      const cap = tierCapacity.trim() ? Number(tierCapacity.trim()) : null
      await upsertEventTicketType({
        eventId,
        name: tierName,
        priceMinor: pricePaise,
        quantityTotal: cap && Number.isFinite(cap) ? cap : null,
      })
      notify('Ticket tier saved.')
      setTierName('')
      setTierFormOpen(false)
      await load()
      onPurchased()
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setSavingTier(false)
    }
  }

  const handleCheckIn = async (e: FormEvent) => {
    e.preventDefault()
    if (!scanCode.trim()) return
    setCheckingIn(true)
    try {
      // Support raw ticket_code or full QR payload campus-ticket:<event>:<code >:<token>
      const raw = scanCode.trim()
      const parts = raw.startsWith('campus-ticket:') ? raw.split(':') : null
      const key = parts && parts.length >= 4 ? parts[3]! : raw
      const res = await checkInEventTicket(eventId, key)
      notify(`Checked in ${res.holder_name || (res.holder_username ? `@${res.holder_username}` : 'attendee')}!`)
      setScanCode('')
      await load()
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setCheckingIn(false)
    }
  }

  if (tiers.length === 0 && !canManage) {
    return null
  }

  return (
    <section className="event-section org-panel-stack" aria-label="Event Ticketing">
      {tiers.length > 0 && (
        <div className="org-card careers-editor-form">
          <h3><Ticket size={16} /> Tickets</h3>
          {tiers.map(tier => {
            const remaining =
              tier.quantity_total != null
                ? Math.max(0, tier.quantity_total - tier.quantity_sold - tier.quantity_reserved)
                : null
            return (
              <div key={tier.id} className="org-list-row careers-placement-app">
                <div>
                  <strong>{tier.name}</strong>
                  <span className="careers-pill" style={{ marginLeft: 6 }}>
                    {tier.price_minor === 0 ? 'Free' : formatMinorInr(tier.price_minor)}
                  </span>
                  <p className="org-muted">
                    {remaining != null ? `${remaining} remaining` : 'Open capacity'} • Max {tier.max_per_user} per person
                  </p>
                </div>
                <div className="org-btn-row">
                  <select
                    aria-label={`Quantity for ${tier.name}`}
                    value={qtyByTier[tier.id] ?? 1}
                    onChange={e =>
                      setQtyByTier(q => ({ ...q, [tier.id]: Number(e.target.value) }))
                    }
                  >
                    {Array.from({ length: Math.min(tier.max_per_user, remaining ?? tier.max_per_user, 10) || 1 }, (_, i) => i + 1).map(n => (
                      <option key={n} value={n}>{n}</option>
                    ))}
                  </select>
                  {tier.price_minor > 0 && !paymentsOn ? (
                    <span className="careers-pill">Paid tickets paused</span>
                  ) : (
                    <button
                      type="button"
                      className="org-btn-primary"
                      disabled={reservingTierId === tier.id || (remaining !== null && remaining <= 0)}
                      onClick={() => void handleBuyTier(tier)}
                    >
                      {remaining !== null && remaining <= 0
                        ? 'Sold Out'
                        : tier.price_minor === 0
                          ? 'Claim Ticket'
                          : 'Reserve & Pay'}
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {canManage && (
        <div className="org-card careers-editor-form">
          <div className="org-section-head">
            <h4><QrCode size={15} /> Organizer Ticketing & Check-In ({orgTickets.length} issued)</h4>
            <button
              type="button"
              className="org-btn-secondary"
              onClick={() => setTierFormOpen(v => !v)}
            >
              <Plus size={14} /> Add Ticket Tier
            </button>
          </div>

          {tierFormOpen && (
            <form className="careers-subcard" onSubmit={handleCreateTier}>
              <div className="org-form-grid">
                <label className="careers-field">
                  <span>Tier Name *</span>
                  <input
                    type="text"
                    required
                    value={tierName}
                    onChange={e => setTierName(e.target.value)}
                    placeholder="Early Bird Pass"
                  />
                </label>
                <label className="careers-field">
                  <span>Price (INR)</span>
                  <input
                    type="number"
                    min={0}
                    step="1"
                    value={paymentsOn ? tierPriceRupees : '0'}
                    disabled={!paymentsOn}
                    onChange={e => setTierPriceRupees(e.target.value)}
                  />
                </label>
                <label className="careers-field">
                  <span>Total Capacity</span>
                  <input
                    type="number"
                    min={1}
                    value={tierCapacity}
                    onChange={e => setTierCapacity(e.target.value)}
                  />
                </label>
              </div>
              <button type="submit" className="org-btn-primary" disabled={savingTier}>
                {savingTier ? 'Saving...' : 'Save Ticket Tier'}
              </button>
            </form>
          )}

          {orgTickets.length > 0 && (
            <form className="careers-msg-compose" onSubmit={handleCheckIn}>
              <input
                type="text"
                value={scanCode}
                onChange={e => setScanCode(e.target.value)}
                placeholder="Enter or scan TKT-... code or QR payload to check in"
              />
              <button type="submit" className="org-btn-primary" disabled={checkingIn || !scanCode.trim()}>
                <CheckCircle2 size={14} /> Check In
              </button>
            </form>
          )}
        </div>
      )}

      {paymentsOn && (
        <PaymentCheckoutSheet
          order={checkoutOrder}
          title="Event Ticket Checkout"
          onClose={() => setCheckoutOrder(null)}
          onVerified={() => {
            setCheckoutOrder(null)
            void load()
            onPurchased()
          }}
          notify={notify}
        />
      )}
    </section>
  )
}
