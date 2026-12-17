import { encodeBase64UrlBytes } from './fcm.ts'

export type LiveKitTokenGrants = {
  room: string
  roomJoin?: boolean
  canPublish?: boolean
  canSubscribe?: boolean
  canPublishData?: boolean
}

export type SignLiveKitTokenInput = {
  apiKey: string
  apiSecret: string
  identity: string
  name?: string
  metadata?: string
  ttlSeconds?: number
  nowEpochSeconds?: number
  grants: LiveKitTokenGrants
}

function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

function decodeBase64UrlBytes(b64u: string): Uint8Array | null {
  if (!b64u) return null
  const norm = b64u.replace(/-/g, '+').replace(/_/g, '/')
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4))
  try {
    const raw = atob(norm + pad)
    const out = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

async function importHmacKey(secret: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages,
  )
}

/**
 * Mints a standard LiveKit AccessToken JWT (HS256) using pure Web Crypto so
 * Supabase Edge Functions need zero heavy Node/CJS SDK dependencies.
 */
export async function signLiveKitAccessToken(input: SignLiveKitTokenInput): Promise<{
  token: string
  expiresAt: number
}> {
  if (!input.apiKey || !input.apiSecret) {
    throw new Error('LiveKit credentials are missing')
  }
  if (!input.identity || !input.grants?.room) {
    throw new Error('identity and grants.room are required')
  }

  const now = Math.floor(input.nowEpochSeconds ?? Date.now() / 1000)
  const ttl = Math.max(30, Math.min(900, Math.floor(input.ttlSeconds ?? 300)))
  const exp = now + ttl
  const enc = new TextEncoder()

  const headerB64 = encodeBase64UrlBytes(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
  const claims: Record<string, unknown> = {
    iss: input.apiKey,
    sub: input.identity,
    nbf: now - 10,
    exp,
    jti: input.identity,
    video: {
      roomJoin: input.grants.roomJoin ?? true,
      room: input.grants.room,
      canPublish: input.grants.canPublish ?? true,
      canSubscribe: input.grants.canSubscribe ?? true,
      canPublishData: input.grants.canPublishData ?? true,
    },
  }
  if (input.name) claims.name = input.name
  if (input.metadata) claims.metadata = input.metadata

  const payloadB64 = encodeBase64UrlBytes(enc.encode(JSON.stringify(claims)))
  const signingInput = `${headerB64}.${payloadB64}`

  const key = await importHmacKey(input.apiSecret, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(signingInput))
  const sigB64 = encodeBase64UrlBytes(new Uint8Array(sig))

  return {
    token: `${signingInput}.${sigB64}`,
    expiresAt: exp,
  }
}

export type VerifiedLiveKitWebhook = {
  ok: boolean
  reason?: string
  claims?: Record<string, unknown>
}

/**
 * Verifies a LiveKit webhook Authorization JWT (`Bearer <jwt>` or `<jwt>`)
 * per LiveKit's webhook specification:
 *   1. Valid HS256 signature with LIVEKIT_API_SECRET
 *   2. `iss` matches LIVEKIT_API_KEY
 *   3. `exp` / `nbf` window is valid (with small clock skew)
 *   4. `sha256` base64 digest claim matches SHA-256 of the raw request body
 */
export async function verifyLiveKitWebhook(params: {
  authorizationHeader: string | null
  rawBody: string
  apiKey: string
  apiSecret: string
  nowEpochSeconds?: number
}): Promise<VerifiedLiveKitWebhook> {
  const { apiKey, apiSecret, rawBody } = params
  if (!apiKey || !apiSecret) {
    return { ok: false, reason: 'webhook_not_configured' }
  }

  const rawAuth = (params.authorizationHeader ?? '').trim()
  const jwt = rawAuth.toLowerCase().startsWith('bearer ') ? rawAuth.slice(7).trim() : rawAuth
  const parts = jwt.split('.')
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, reason: 'malformed_authorization' }
  }

  const headerBytes = decodeBase64UrlBytes(parts[0])
  const payloadBytes = decodeBase64UrlBytes(parts[1])
  const sigBytes = decodeBase64UrlBytes(parts[2])
  if (!headerBytes || !payloadBytes || !sigBytes) {
    return { ok: false, reason: 'invalid_base64' }
  }

  let header: { alg?: string }
  let claims: Record<string, unknown>
  try {
    header = JSON.parse(new TextDecoder().decode(headerBytes)) as { alg?: string }
    claims = JSON.parse(new TextDecoder().decode(payloadBytes)) as Record<string, unknown>
  } catch {
    return { ok: false, reason: 'invalid_json_claims' }
  }

  if (header.alg !== 'HS256') {
    return { ok: false, reason: 'unsupported_alg' }
  }

  const key = await importHmacKey(apiSecret, ['verify'])
  const sigCopy = new Uint8Array(sigBytes.length)
  sigCopy.set(sigBytes)
  const validSig = await crypto.subtle.verify(
    'HMAC',
    key,
    sigCopy.buffer as ArrayBuffer,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  )
  if (!validSig) {
    return { ok: false, reason: 'invalid_signature' }
  }

  const now = Math.floor(params.nowEpochSeconds ?? Date.now() / 1000)
  if (claims.iss !== apiKey) {
    return { ok: false, reason: 'issuer_mismatch' }
  }
  if (typeof claims.exp === 'number' && claims.exp + 30 < now) {
    return { ok: false, reason: 'expired_token' }
  }
  if (typeof claims.nbf === 'number' && claims.nbf - 60 > now) {
    return { ok: false, reason: 'token_not_yet_valid' }
  }

  const digestClaim = typeof claims.sha256 === 'string' ? claims.sha256 : ''
  if (!digestClaim) {
    return { ok: false, reason: 'missing_sha256_claim' }
  }

  const digestBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawBody))
  const digestBytes = new Uint8Array(digestBuffer)
  let bin = ''
  for (let i = 0; i < digestBytes.length; i += 1) bin += String.fromCharCode(digestBytes[i])
  const computedBase64 = btoa(bin)
  const computedBase64Url = encodeBase64UrlBytes(digestBytes)

  // LiveKit signs standard base64 in sha256; accept either canonical base64 or base64url matches
  if (!constantTimeEqual(digestClaim, computedBase64) && !constantTimeEqual(digestClaim, computedBase64Url)) {
    return { ok: false, reason: 'body_digest_mismatch' }
  }

  return { ok: true, claims }
}
