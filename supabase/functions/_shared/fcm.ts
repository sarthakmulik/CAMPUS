import type { EnvReader } from './mediaSecurity.ts'

export type FcmServiceAccount = {
  project_id: string
  client_email: string
  private_key: string
}

export type FcmDeliveryResult = 'ok' | 'stale' | 'failed'

export function encodeBase64UrlBytes(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i])
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function parseFcmServiceAccount(raw: string | undefined): {
  account: FcmServiceAccount | null
  error?: string
} {
  if (!raw || !raw.trim()) {
    return { account: null, error: 'FCM_SERVICE_ACCOUNT is not set' }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<FcmServiceAccount>
    if (parsed.project_id && parsed.client_email && parsed.private_key) {
      return {
        account: {
          project_id: parsed.project_id,
          client_email: parsed.client_email,
          private_key: parsed.private_key,
        },
      }
    }
    return {
      account: null,
      error: 'FCM_SERVICE_ACCOUNT is incomplete — need project_id, client_email and private_key',
    }
  } catch (err) {
    return {
      account: null,
      error: `FCM_SERVICE_ACCOUNT is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export function isStaleFcmError(status: number, bodyJson: unknown): boolean {
  if (status === 404) return true
  if (status !== 400 || !bodyJson || typeof bodyJson !== 'object') return false
  const errObj = (bodyJson as { error?: { status?: string; details?: { errorCode?: string }[] } }).error
  const code = errObj?.details?.find((d) => d?.errorCode)?.errorCode ?? errObj?.status ?? ''
  return code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH' || code === 'THIRD_PARTY_AUTH_ERROR'
}

export type FcmSendOptions = {
  token: string
  data: Record<string, string>
  androidTtlSeconds?: number
  collapseKey?: string
  fetcher?: typeof fetch
}

/**
 * Shared FCM HTTP v1 client (used by both `push-deliver` and `call-signal`).
 * Keeps service-account private keys strictly on the server and caches OAuth
 * bearer tokens across requests within an Edge Function isolate.
 */
export class FcmClient {
  readonly account: FcmServiceAccount | null
  readonly configError?: string
  private cachedToken: { value: string; expiresAt: number } | null = null

  constructor(env: EnvReader) {
    const parsed = parseFcmServiceAccount(env('FCM_SERVICE_ACCOUNT'))
    this.account = parsed.account
    this.configError = parsed.error
  }

  isConfigured(): boolean {
    return this.account !== null
  }

  invalidateCachedToken(): void {
    this.cachedToken = null
  }

  async getAccessToken(fetcher: typeof fetch = fetch): Promise<string> {
    if (!this.account) throw new Error('FCM not configured')
    if (this.cachedToken && this.cachedToken.expiresAt > Date.now() + 60_000) {
      return this.cachedToken.value
    }

    const pem = this.account.private_key
      .replace('-----BEGIN PRIVATE KEY-----', '')
      .replace('-----END PRIVATE KEY-----', '')
      .replace(/\s+/g, '')
    const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0))
    const key = await crypto.subtle.importKey(
      'pkcs8',
      der,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    )

    const now = Math.floor(Date.now() / 1000)
    const enc = new TextEncoder()
    const header = encodeBase64UrlBytes(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))
    const claims = encodeBase64UrlBytes(
      enc.encode(
        JSON.stringify({
          iss: this.account.client_email,
          scope: 'https://www.googleapis.com/auth/firebase.messaging',
          aud: 'https://oauth2.googleapis.com/token',
          iat: now,
          exp: now + 3600,
        }),
      ),
    )

    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      key,
      enc.encode(`${header}.${claims}`),
    )
    const assertion = `${header}.${claims}.${encodeBase64UrlBytes(new Uint8Array(signature))}`

    const res = await fetcher('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${assertion}`,
    })
    if (!res.ok) throw new Error(`FCM auth failed: ${res.status}`)

    const json = (await res.json()) as { access_token: string; expires_in: number }
    this.cachedToken = {
      value: json.access_token,
      expiresAt: Date.now() + Number(json.expires_in || 3600) * 1000,
    }
    return this.cachedToken.value
  }

  /**
   * Sends a high-priority data-only FCM message so Android's
   * `CampusMessagingService` retains full control over wakeups, CallStyle
   * notifications, monochrome icons, and foreground cancellation.
   */
  async sendDataMessage(opts: FcmSendOptions): Promise<FcmDeliveryResult> {
    if (!this.account) return 'failed'
    const fetcher = opts.fetcher ?? fetch
    let accessToken: string
    try {
      accessToken = await this.getAccessToken(fetcher)
    } catch {
      return 'failed'
    }

    const androidBlock: Record<string, unknown> = {
      priority: 'high',
    }
    if (typeof opts.androidTtlSeconds === 'number' && opts.androidTtlSeconds > 0) {
      androidBlock.ttl = `${Math.floor(opts.androidTtlSeconds)}s`
    }
    if (opts.collapseKey) {
      androidBlock.collapse_key = opts.collapseKey
    }

    const sanitizedData: Record<string, string> = {}
    for (const [k, v] of Object.entries(opts.data)) {
      if (v !== undefined && v !== null) {
        sanitizedData[k] = String(v)
      }
    }

    const res = await fetcher(
      `https://fcm.googleapis.com/v1/projects/${this.account.project_id}/messages:send`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token: opts.token,
            data: sanitizedData,
            android: androidBlock,
          },
        }),
      },
    )

    if (res.ok) return 'ok'
    if (res.status === 401) {
      this.cachedToken = null
      return 'failed'
    }
    const bodyJson = await res.json().catch(() => null)
    if (isStaleFcmError(res.status, bodyJson)) return 'stale'
    return 'failed'
  }
}
