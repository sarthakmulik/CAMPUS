import { supabase } from './supabase'
import { friendlyMessage } from './db'

export function isPaymentsEnabled(): boolean {
  try {
    return (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_PAYMENTS_ENABLED === 'true'
  } catch {
    return false
  }
}

function assertPaymentsEnabled(actionLabel = 'Online payments'): void {
  if (!isPaymentsEnabled()) {
    throw new Error(`${actionLabel} are disabled for the initial CAMPUS release.`)
  }
}

export type MonetizationStreamKey =
  | 'subscription'
  | 'job_promotion'
  | 'event_ticket'
  | 'ad_campaign'

export type SubscriptionPlanId = 'free' | 'starter_org' | 'growth_employer' | 'campus_pro'
export type BillingCycle = 'monthly' | 'annual'
export type SubscriptionStatus = 'trialing' | 'active' | 'past_due' | 'cancelled' | 'expired'

export type PaymentOrderStatus =
  | 'created'
  | 'pending'
  | 'authorized'
  | 'captured'
  | 'failed'
  | 'expired'
  | 'cancelled'
  | 'refunded'
  | 'partially_refunded'

export type PromotionPlacementType = 'featured' | 'sponsored' | 'priority'
export type PromotionStatus =
  | 'pending_payment'
  | 'pending_review'
  | 'active'
  | 'rejected'
  | 'expired'
  | 'cancelled'

export type TicketStatus = 'valid' | 'checked_in' | 'cancelled' | 'refunded'
export type RefundStatus = 'requested' | 'approved' | 'processing' | 'processed' | 'failed' | 'rejected'

export interface CommissionRule {
  stream_key: MonetizationStreamKey
  display_name: string
  commission_bps: number
  provider_fee_bps: number
  fixed_fee_minor: number
  base_unit_price_minor: number
  currency: string
  updated_at: string
}

export interface SubscriptionPlan {
  id: SubscriptionPlanId
  name: string
  tagline: string
  monthly_price_minor: number
  annual_price_minor: number
  currency: string
  max_active_jobs: number
  max_active_events: number
  max_team_members: number
  promo_discount_bps: number
  priority_support: boolean
  features: string[]
  is_active: boolean
  sort_order: number
}

export interface OrganizationSubscription {
  id: string
  organization_id: string
  plan_id: SubscriptionPlanId
  billing_cycle: BillingCycle
  status: SubscriptionStatus
  current_period_start: string
  current_period_end: string | null
  grace_until: string | null
  cancel_at_period_end: boolean
  latest_order_id: string | null
}

export interface OrgEntitlementsPayload {
  organization_id: string
  effective_plan: SubscriptionPlan
  subscription: OrganizationSubscription | null
  usage: {
    active_jobs: number
    active_events: number
    team_members: number
  }
}

export interface PaymentOrderRecord {
  id: string
  order_number: string
  payer_user_id: string
  organization_id: string | null
  order_kind: MonetizationStreamKey
  target_id: string
  provider: 'razorpay' | 'unconfigured'
  provider_order_id: string | null
  provider_payment_id: string | null
  amount_minor: number
  currency: string
  status: PaymentOrderStatus
  failure_reason: string | null
  expires_at: string
  paid_at: string | null
  metadata: Record<string, unknown>
  created_at: string
}

export interface BillingInvoiceRecord {
  id: string
  invoice_number: string
  organization_id: string | null
  payer_user_id: string
  payment_order_id: string
  stream_key: MonetizationStreamKey
  line_summary: string
  subtotal_minor: number
  commission_minor: number
  total_minor: number
  currency: string
  status: 'issued' | 'paid' | 'void' | 'refunded'
  issued_at: string
  paid_at: string | null
}

export interface FinancialLedgerEntry {
  id: string
  parent_entry_id: string | null
  payment_order_id: string | null
  organization_id: string | null
  stream_key: MonetizationStreamKey
  entry_kind: 'charge' | 'refund_reversal' | 'dispute_hold' | 'dispute_release' | 'settlement_payout'
  gross_amount_minor: number
  provider_fee_minor: number
  platform_commission_minor: number
  org_payable_minor: number
  refund_amount_minor: number
  net_settlement_minor: number
  currency: string
  transaction_ref: string
  settlement_status: 'pending' | 'eligible' | 'settled' | 'reversed' | 'disputed'
  created_at: string
}

export interface OpportunityPromotionRecord {
  id: string
  opportunity_id: string
  organization_id: string
  placement_type: PromotionPlacementType
  duration_days: 7 | 14 | 30
  amount_minor: number
  currency: string
  status: PromotionStatus
  payment_order_id: string | null
  starts_at: string | null
  ends_at: string | null
  impressions_count: number
  clicks_count: number
  review_note: string | null
  created_at: string
  opportunity_title?: string
  organization_name?: string
}

export interface ActiveOpportunityPromotionBadge {
  opportunity_id: string
  placement_type: PromotionPlacementType
  starts_at: string
  ends_at: string
}

export interface EventTicketTypeRecord {
  id: string
  event_id: string
  organization_id: string | null
  name: string
  description: string
  price_minor: number
  currency: string
  quantity_total: number | null
  quantity_reserved: number
  quantity_sold: number
  max_per_user: number
  sale_starts_at: string | null
  sale_ends_at: string | null
  is_active: boolean
}

export interface MyEventTicketRow {
  id: string
  ticket_code: string
  qr_token: string
  order_id: string
  event_id: string
  event_slug: string
  event_title: string
  starts_at: string
  venue: string | null
  tier_name: string
  price_minor: number
  status: TicketStatus
  checked_in_at: string | null
  issued_at: string
  payment_order_id: string | null
}

export interface PaymentRefundRecord {
  id: string
  payment_order_id: string
  organization_id: string | null
  requested_by: string
  refund_type: 'full' | 'partial'
  amount_minor: number
  currency: string
  reason: string
  status: RefundStatus
  provider_refund_id: string | null
  failure_reason: string | null
  retry_count: number
  created_at: string
}

export interface StaffFinanceOverview {
  orders: PaymentOrderRecord[]
  refunds: PaymentRefundRecord[]
  promotions: OpportunityPromotionRecord[]
  subscriptions: (OrganizationSubscription & { organization_name?: string })[]
}

export type ProviderCheckoutResponse =
  | { status: 'ready'; provider: string; orderId: string; orderNumber: string; providerOrderId: string; amountMinor: number; currency: string; checkoutKeyId: string | null }
  | { status: 'already_paid'; orderId: string }
  | { status: 'provider_not_configured'; provider: string; requiredEnvVars: string[]; message: string }

/* ================================================== PURE MONEY MATH HELPERS */

/**
 * Formats an integer minor currency value (paise -> ₹) cleanly without floating-point rounding drift.
 */
export function formatMinorInr(minor: number | null | undefined): string {
  const safe = Number.isFinite(minor ?? NaN) ? Math.trunc(minor as number) : 0
  const sign = safe < 0 ? '-' : ''
  const abs = Math.abs(safe)
  const rupees = Math.floor(abs / 100)
  const paise = abs % 100
  const formattedRupees = rupees.toLocaleString('en-IN')
  return paise === 0 ? `${sign}₹${formattedRupees}` : `${sign}₹${formattedRupees}.${String(paise).padStart(2, '0')}`
}

/**
 * Integer-only basis-point commission & payable split (mirrors SQL 0122 `_record_order_settlement`).
 */
export function calculateCommissionSplit(params: {
  grossMinor: number
  commissionBps: number
  providerFeeBps: number
  fixedFeeMinor?: number
  orgReceivesPayout?: boolean
}): {
  grossMinor: number
  platformCommissionMinor: number
  providerFeeMinor: number
  orgPayableMinor: number
} {
  const gross = Math.max(0, Math.trunc(params.grossMinor))
  const commission = Math.floor((gross * params.commissionBps + 5000) / 10000)
  let providerFee = Math.floor((gross * params.providerFeeBps + 5000) / 10000) + Math.max(0, Math.trunc(params.fixedFeeMinor ?? 0))
  if (commission + providerFee > gross) {
    providerFee = Math.max(0, gross - commission)
  }
  const orgPayable = params.orgReceivesPayout ? Math.max(0, gross - commission - providerFee) : 0
  return {
    grossMinor: gross,
    platformCommissionMinor: commission,
    providerFeeMinor: providerFee,
    orgPayableMinor: orgPayable,
  }
}

/* ===================================================================== RPCs */

async function rpc<T>(fn: string, params: Record<string, unknown>, fallback: string): Promise<T> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc(fn, params)
  if (error) throw new Error(friendlyMessage(error) || fallback)
  return data as T
}

export async function fetchSubscriptionPlans(): Promise<SubscriptionPlan[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('subscription_plans')
    .select('*')
    .order('sort_order', { ascending: true })
  if (error) throw new Error(friendlyMessage(error) || 'Could not load plans.')
  return (Array.isArray(data) ? data : []) as SubscriptionPlan[]
}

export async function fetchCommissionRules(): Promise<CommissionRule[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('monetization_commission_rules')
    .select('*')
    .order('stream_key', { ascending: true })
  if (error) throw new Error(friendlyMessage(error) || 'Could not load commission rules.')
  return (Array.isArray(data) ? data : []) as CommissionRule[]
}

export async function fetchOrgEntitlements(orgId: string): Promise<OrgEntitlementsPayload> {
  return rpc<OrgEntitlementsPayload>(
    'get_org_subscription_entitlements',
    { p_org_id: orgId },
    'Could not load organization plan entitlements.',
  )
}

export async function startSubscriptionOrder(
  orgId: string,
  planId: SubscriptionPlanId,
  billingCycle: BillingCycle,
): Promise<PaymentOrderRecord> {
  if (planId !== 'free') {
    assertPaymentsEnabled('Paid organization subscriptions')
  }
  return rpc<PaymentOrderRecord>(
    'start_subscription_order',
    { p_org_id: orgId, p_plan_id: planId, p_billing_cycle: billingCycle },
    'Could not initiate subscription order.',
  )
}

export async function cancelOrgSubscription(orgId: string): Promise<OrganizationSubscription> {
  return rpc<OrganizationSubscription>(
    'cancel_org_subscription',
    { p_org_id: orgId },
    'Could not cancel subscription.',
  )
}

export async function fetchOrgPaymentOrders(orgId: string): Promise<PaymentOrderRecord[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('payment_orders')
    .select('*')
    .eq('organization_id', orgId)
    .order('created_at', { ascending: false })
    .limit(50)
  if (error) throw new Error(friendlyMessage(error) || 'Could not load orders.')
  return (Array.isArray(data) ? data : []) as PaymentOrderRecord[]
}

export async function fetchOrgInvoices(orgId: string): Promise<BillingInvoiceRecord[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('billing_invoices')
    .select('*')
    .eq('organization_id', orgId)
    .order('issued_at', { ascending: false })
    .limit(50)
  if (error) throw new Error(friendlyMessage(error) || 'Could not load invoices.')
  return (Array.isArray(data) ? data : []) as BillingInvoiceRecord[]
}

export async function fetchOrgLedgerEntries(orgId: string): Promise<FinancialLedgerEntry[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('financial_ledger_entries')
    .select('*')
    .eq('organization_id', orgId)
    .order('created_at', { ascending: false })
    .limit(80)
  if (error) throw new Error(friendlyMessage(error) || 'Could not load financial ledger.')
  return (Array.isArray(data) ? data : []) as FinancialLedgerEntry[]
}

export async function fetchOrgRefunds(orgId: string): Promise<PaymentRefundRecord[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('payment_refunds')
    .select('*')
    .eq('organization_id', orgId)
    .order('created_at', { ascending: false })
    .limit(50)
  if (error) throw new Error(friendlyMessage(error) || 'Could not load refunds.')
  return (Array.isArray(data) ? data : []) as PaymentRefundRecord[]
}

export async function requestPaymentRefund(params: {
  paymentOrderId: string
  amountMinor?: number | null
  reason: string
}): Promise<PaymentRefundRecord> {
  assertPaymentsEnabled('In-app payment refunds')
  return rpc<PaymentRefundRecord>(
    'request_payment_refund',
    {
      p_payment_order_id: params.paymentOrderId,
      p_amount_minor: params.amountMinor ?? null,
      p_reason: params.reason.trim(),
    },
    'Could not submit refund request.',
  )
}

export async function requestOpportunityPromotion(params: {
  opportunityId: string
  placementType: PromotionPlacementType
  durationDays: 7 | 14 | 30
}): Promise<{ promotion: OpportunityPromotionRecord; order: PaymentOrderRecord }> {
  assertPaymentsEnabled('Paid job promotions')
  return rpc<{ promotion: OpportunityPromotionRecord; order: PaymentOrderRecord }>(
    'request_opportunity_promotion',
    {
      p_opportunity_id: params.opportunityId,
      p_placement_type: params.placementType,
      p_duration_days: params.durationDays,
    },
    'Could not create promotion request.',
  )
}

export async function fetchOrgOpportunityPromotions(
  orgId: string,
): Promise<OpportunityPromotionRecord[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('opportunity_promotions')
    .select('*')
    .eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (error) return []
  return (Array.isArray(data) ? data : []) as OpportunityPromotionRecord[]
}

export async function fetchActiveOpportunityPromotions(): Promise<ActiveOpportunityPromotionBadge[]> {
  if (!supabase) return []
  const data = await rpc<ActiveOpportunityPromotionBadge[]>(
    'list_active_opportunity_promotions',
    {},
    'Could not load promoted badges.',
  ).catch(() => [])
  return Array.isArray(data) ? data : []
}

/* =================================================== PAID EVENTS & TICKETING */

export async function fetchEventTicketTypes(eventId: string): Promise<EventTicketTypeRecord[]> {
  if (!supabase || !eventId) return []
  await supabase.rpc('release_expired_ticket_reservations', { p_event_id: eventId }).then(() => undefined, () => undefined)
  const { data, error } = await supabase
    .from('event_ticket_types')
    .select('*')
    .eq('event_id', eventId)
    .eq('is_active', true)
    .order('sort_order', { ascending: true })
  if (error) return []
  return (Array.isArray(data) ? data : []) as EventTicketTypeRecord[]
}

export async function upsertEventTicketType(params: {
  eventId: string
  ticketTypeId?: string | null
  name: string
  description?: string
  priceMinor: number
  quantityTotal?: number | null
  maxPerUser?: number
  saleStartsAt?: string | null
  saleEndsAt?: string | null
  isActive?: boolean
}): Promise<EventTicketTypeRecord> {
  const safePrice = Math.max(0, Math.trunc(params.priceMinor))
  if (safePrice > 0) {
    assertPaymentsEnabled('Paid event tickets')
  }
  return rpc<EventTicketTypeRecord>(
    'upsert_event_ticket_type',
    {
      p_event_id: params.eventId,
      p_ticket_type_id: params.ticketTypeId ?? null,
      p_name: params.name.trim(),
      p_description: params.description?.trim() ?? '',
      p_price_minor: safePrice,
      p_quantity_total: params.quantityTotal ?? null,
      p_max_per_user: params.maxPerUser ?? 2,
      p_sale_starts_at: params.saleStartsAt ?? null,
      p_sale_ends_at: params.saleEndsAt ?? null,
      p_is_active: params.isActive ?? true,
    },
    'Could not save ticket tier.',
  )
}

export async function reserveEventTicketOrder(
  ticketTypeId: string,
  quantity: number,
  opts?: { isFreeTier?: boolean },
): Promise<{ ticket_order: unknown; order: PaymentOrderRecord | null; free_issued: boolean }> {
  if (!opts?.isFreeTier) {
    assertPaymentsEnabled('Paid event tickets')
  }
  return rpc(
    'reserve_event_ticket_order',
    { p_ticket_type_id: ticketTypeId, p_quantity: quantity },
    'Could not reserve event tickets.',
  )
}

export async function fetchMyEventTickets(): Promise<MyEventTicketRow[]> {
  if (!supabase) return []
  const rows = await rpc<MyEventTicketRow[]>(
    'list_my_event_tickets',
    {},
    'Could not load your event tickets.',
  )
  return Array.isArray(rows) ? rows : []
}

export async function fetchEventOrganizerTickets(eventId: string): Promise<
  { id: string; ticket_code: string; status: TicketStatus; checked_in_at: string | null; issued_at: string }[]
> {
  if (!supabase || !eventId) return []
  const { data, error } = await supabase
    .from('event_tickets')
    .select('id, ticket_code, status, checked_in_at, issued_at')
    .eq('event_id', eventId)
    .order('issued_at', { ascending: false })
  if (error) return []
  return (Array.isArray(data) ? data : []) as {
    id: string
    ticket_code: string
    status: TicketStatus
    checked_in_at: string | null
    issued_at: string
  }[]
}

export async function checkInEventTicket(
  eventId: string,
  ticketCodeOrQr: string,
): Promise<{ checked_in: boolean; holder_name: string | null; holder_username: string | null }> {
  return rpc(
    'check_in_event_ticket',
    { p_event_id: eventId, p_ticket_code_or_qr: ticketCodeOrQr.trim() },
    'Ticket check-in failed.',
  )
}

export async function startPaidCampaignOrder(params: {
  campaignId: string
  orgId: string
  budgetMinor: number
}): Promise<PaymentOrderRecord> {
  assertPaymentsEnabled('Paid campaign budgets')
  return rpc<PaymentOrderRecord>(
    'start_paid_campaign_order',
    {
      p_campaign_id: params.campaignId,
      p_org_id: params.orgId,
      p_budget_minor: Math.trunc(params.budgetMinor),
    },
    'Could not initiate paid campaign order.',
  )
}

/* ====================================================== PROVIDER EDGE CALLS */

async function extractEdgeErrorPayload(error: unknown): Promise<Record<string, unknown> | null> {
  if (!error || typeof error !== 'object') return null
  const ctx = (error as { context?: unknown }).context
  if (ctx && typeof (ctx as Response).clone === 'function') {
    try {
      const json = await (ctx as Response).clone().json()
      if (json && typeof json === 'object') return json as Record<string, unknown>
    } catch {
      return null
    }
  }
  return null
}

export async function createProviderCheckoutSession(
  orderId: string,
): Promise<ProviderCheckoutResponse> {
  assertPaymentsEnabled('Payment checkout')
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.functions.invoke('payment-checkout', {
    body: { action: 'create_order', orderId },
  })
  const errPayload = error ? await extractEdgeErrorPayload(error) : null
  const candidate = (errPayload ?? data) as Record<string, unknown> | null
  if (candidate && candidate.error === 'provider_not_configured') {
    return {
      status: 'provider_not_configured',
      provider: typeof candidate.provider === 'string' ? candidate.provider : 'razorpay',
      requiredEnvVars: Array.isArray(candidate.requiredEnvVars)
        ? (candidate.requiredEnvVars as string[])
        : ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'],
      message:
        typeof candidate.message === 'string'
          ? candidate.message
          : 'Payment gateway is not configured on this deployment yet.',
    }
  }
  if (error) {
    const serverMsg = typeof errPayload?.error === 'string' ? errPayload.error : null
    throw new Error(serverMsg || friendlyMessage(error) || 'Could not initialize payment checkout.')
  }
  return data as ProviderCheckoutResponse
}

export async function verifyProviderCheckoutPayment(params: {
  orderId: string
  providerOrderId: string
  providerPaymentId: string
  signature: string
}): Promise<{ verified: boolean; settlement?: unknown }> {
  assertPaymentsEnabled('Payment verification')
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.functions.invoke('payment-checkout', {
    body: { action: 'verify_payment', ...params },
  })
  if (error) {
    const errPayload = await extractEdgeErrorPayload(error)
    const serverMsg = typeof errPayload?.error === 'string' ? errPayload.error : null
    throw new Error(serverMsg || friendlyMessage(error) || 'Payment verification failed.')
  }
  return data as { verified: boolean; settlement?: unknown }
}

export async function issueRefundViaEdge(refundId: string): Promise<{ refunded: boolean }> {
  assertPaymentsEnabled('Provider refunds')
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.functions.invoke('payment-checkout', {
    body: { action: 'issue_refund', refundId },
  })
  if (error) {
    const errPayload = await extractEdgeErrorPayload(error)
    const serverMsg = typeof errPayload?.error === 'string' ? errPayload.error : null
    throw new Error(serverMsg || friendlyMessage(error) || 'Could not issue refund with provider.')
  }
  return data as { refunded: boolean }
}

/* ============================================================ STAFF FINANCE */

export async function fetchStaffFinanceOverview(): Promise<StaffFinanceOverview> {
  return rpc<StaffFinanceOverview>(
    'staff_finance_overview',
    {},
    'Could not load finance overview.',
  )
}

export async function reviewOpportunityPromotion(
  promotionId: string,
  approve: boolean,
  note?: string,
): Promise<OpportunityPromotionRecord> {
  assertPaymentsEnabled('Paid promotion moderation')
  return rpc<OpportunityPromotionRecord>(
    'staff_review_opportunity_promotion',
    { p_promotion_id: promotionId, p_approve: approve, p_note: note ?? null },
    'Could not review job promotion.',
  )
}

export async function updateCommissionRule(params: {
  streamKey: MonetizationStreamKey
  commissionBps: number
  providerFeeBps: number
  fixedFeeMinor: number
  baseUnitPriceMinor: number
}): Promise<CommissionRule> {
  assertPaymentsEnabled('Commission rule updates')
  return rpc<CommissionRule>(
    'staff_update_commission_rule',
    {
      p_stream_key: params.streamKey,
      p_commission_bps: Math.trunc(params.commissionBps),
      p_provider_fee_bps: Math.trunc(params.providerFeeBps),
      p_fixed_fee_minor: Math.trunc(params.fixedFeeMinor),
      p_base_unit_price_minor: Math.trunc(params.baseUnitPriceMinor),
    },
    'Could not update commission rule.',
  )
}

export async function rejectPaymentRefund(
  refundId: string,
  reason: string,
): Promise<PaymentRefundRecord> {
  assertPaymentsEnabled('Refund administration')
  return rpc<PaymentRefundRecord>(
    'staff_reject_payment_refund',
    { p_refund_id: refundId, p_reason: reason.trim() },
    'Could not reject refund.',
  )
}
