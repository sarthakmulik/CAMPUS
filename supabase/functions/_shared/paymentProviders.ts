import type { EnvReader } from './mediaSecurity.ts'

export type PaymentOrderCreateArgs = {
  internalOrderId: string
  orderNumber: string
  amountMinor: number
  currency: string
  notes?: Record<string, string>
}

export type PaymentOrderCreateResult = {
  provider: 'razorpay'
  providerOrderId: string
  checkoutKeyId: string
  raw: Record<string, unknown>
}

export type ProviderPaymentSnapshot = {
  providerPaymentId: string
  providerOrderId: string | null
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed' | string
  amountMinor: number
  currency: string
  raw: Record<string, unknown>
}

export type ProviderRefundResult = {
  providerRefundId: string
  status: 'processed' | 'pending' | 'failed'
  amountMinor: number
  raw: Record<string, unknown>
}

export interface PaymentProviderAdapter {
  readonly providerName: 'razorpay'
  isConfigured(): boolean
  isWebhookConfigured(): boolean
  publicCheckoutKeyId(): string | null
  createOrder(args: PaymentOrderCreateArgs): Promise<PaymentOrderCreateResult>
  verifyCheckoutSignature(args: {
    providerOrderId: string
    providerPaymentId: string
    signature: string
  }): Promise<boolean>
  verifyWebhookSignature(args: { rawBody: string; signature: string | null }): Promise<boolean>
  fetchPaymentStatus(providerPaymentId: string): Promise<ProviderPaymentSnapshot>
  initiateRefund(args: {
    providerPaymentId: string
    amountMinor: number
    reason: string
  }): Promise<ProviderRefundResult>
}

const enc = new TextEncoder()

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  const bytes = new Uint8Array(sig)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0')
  }
  return hex
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const cleanA = a.trim().toLowerCase()
  const cleanB = b.trim().toLowerCase()
  if (!cleanA || cleanA.length !== cleanB.length) return false
  let diff = 0
  for (let i = 0; i < cleanA.length; i++) {
    diff |= cleanA.charCodeAt(i) ^ cleanB.charCodeAt(i)
  }
  return diff === 0
}

function toBase64Ascii(input: string): string {
  if (typeof btoa === 'function') return btoa(input)
  throw new Error('Base64 encoder unavailable')
}

export class RazorpayProviderAdapter implements PaymentProviderAdapter {
  readonly providerName = 'razorpay' as const
  private readonly keyId: string
  private readonly keySecret: string
  private readonly webhookSecret: string
  private readonly fetcher: typeof fetch

  constructor(env: EnvReader, fetcher: typeof fetch = fetch) {
    this.keyId = (env('RAZORPAY_KEY_ID') ?? '').trim()
    this.keySecret = (env('RAZORPAY_KEY_SECRET') ?? '').trim()
    this.webhookSecret = (env('RAZORPAY_WEBHOOK_SECRET') ?? '').trim()
    this.fetcher = fetcher
  }

  isConfigured(): boolean {
    return Boolean(this.keyId && this.keySecret)
  }

  isWebhookConfigured(): boolean {
    return Boolean(this.webhookSecret)
  }

  publicCheckoutKeyId(): string | null {
    return this.keyId || null
  }

  private authHeader(): string {
    return `Basic ${toBase64Ascii(`${this.keyId}:${this.keySecret}`)}`
  }

  async createOrder(args: PaymentOrderCreateArgs): Promise<PaymentOrderCreateResult> {
    if (!this.isConfigured()) {
      throw new Error('Razorpay API credentials are not configured on the server.')
    }
    const res = await this.fetcher('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: this.authHeader(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: args.amountMinor,
        currency: args.currency,
        receipt: args.orderNumber.slice(0, 40),
        notes: {
          campus_order_id: args.internalOrderId,
          ...(args.notes ?? {}),
        },
      }),
    })
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok || typeof body.id !== 'string') {
      throw new Error(
        (body.error as { description?: string } | undefined)?.description
        || `Razorpay order creation failed (${res.status}).`,
      )
    }
    return {
      provider: 'razorpay',
      providerOrderId: body.id,
      checkoutKeyId: this.keyId,
      raw: body,
    }
  }

  async verifyCheckoutSignature(args: {
    providerOrderId: string
    providerPaymentId: string
    signature: string
  }): Promise<boolean> {
    if (!this.keySecret || !args.signature.trim()) return false
    const expected = await hmacSha256Hex(
      this.keySecret,
      `${args.providerOrderId}|${args.providerPaymentId}`,
    )
    return timingSafeEqualHex(expected, args.signature)
  }

  async verifyWebhookSignature(args: {
    rawBody: string
    signature: string | null
  }): Promise<boolean> {
    if (!this.webhookSecret || !args.signature?.trim()) return false
    const expected = await hmacSha256Hex(this.webhookSecret, args.rawBody)
    return timingSafeEqualHex(expected, args.signature)
  }

  async fetchPaymentStatus(providerPaymentId: string): Promise<ProviderPaymentSnapshot> {
    if (!this.isConfigured()) {
      throw new Error('Razorpay API credentials are not configured.')
    }
    const res = await this.fetcher(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(providerPaymentId)}`,
      {
        method: 'GET',
        headers: { Authorization: this.authHeader() },
      },
    )
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok || typeof body.id !== 'string') {
      throw new Error('Could not verify payment status with provider.')
    }
    return {
      providerPaymentId: body.id,
      providerOrderId: typeof body.order_id === 'string' ? body.order_id : null,
      status: typeof body.status === 'string' ? body.status : 'unknown',
      amountMinor: Number(body.amount ?? 0),
      currency: typeof body.currency === 'string' ? body.currency : 'INR',
      raw: body,
    }
  }

  async initiateRefund(args: {
    providerPaymentId: string
    amountMinor: number
    reason: string
  }): Promise<ProviderRefundResult> {
    if (!this.isConfigured()) {
      throw new Error('Razorpay API credentials are not configured.')
    }
    const res = await this.fetcher(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(args.providerPaymentId)}/refund`,
      {
        method: 'POST',
        headers: {
          Authorization: this.authHeader(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: args.amountMinor,
          notes: { reason: args.reason.slice(0, 250) },
        }),
      },
    )
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok || typeof body.id !== 'string') {
      throw new Error(
        (body.error as { description?: string } | undefined)?.description
        || 'Provider refund failed.',
      )
    }
    const status = body.status === 'processed' ? 'processed' : body.status === 'failed' ? 'failed' : 'pending'
    return {
      providerRefundId: body.id,
      status,
      amountMinor: Number(body.amount ?? args.amountMinor),
      raw: body,
    }
  }
}

export function createPaymentProviderAdapter(
  env: EnvReader,
  fetcher: typeof fetch = fetch,
): PaymentProviderAdapter {
  return new RazorpayProviderAdapter(env, fetcher)
}
