/**
 * Shared authentication, input validation, rate limiting, and safe HTTP helpers
 * for Phase 2 media Edge Functions (`get-imagekit-auth`, `get-b2-upload-url`, `get-media-url`).
 */

export type EnvReader = (key: string) => string | undefined

export type AuthUser = {
  id: string
  jwt: string
  apikey: string
}

export type MediaCaller = {
  role: 'authenticated' | 'anon'
  id: string | null
  jwt: string
  apikey: string
}

export type AuthVerifier = (
  req: Request,
  env: EnvReader,
) => Promise<AuthUser | null>

export type MediaViewerVerifier = (
  req: Request,
  env: EnvReader,
) => Promise<AuthUser | MediaCaller | null>

export type ConversationVerifier = (
  caller: AuthUser,
  env: EnvReader,
  conversationId: string,
) => Promise<boolean>

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function buildCorsHeaders(env: EnvReader): Record<string, string> {
  const origin = (env('ALLOWED_ORIGINS') ?? '*').trim() || '*'
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin, Authorization',
  }
}

export function jsonResponse(
  status: number,
  body: unknown,
  env: EnvReader,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, private, max-age=0',
      'Pragma': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      ...buildCorsHeaders(env),
      ...extraHeaders,
    },
  })
}

export function handlePreflight(req: Request, env: EnvReader): Response | null {
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      status: 200,
      headers: {
        ...buildCorsHeaders(env),
        'Cache-Control': 'max-age=600',
      },
    })
  }
  if (req.method !== 'POST') {
    return jsonResponse(405, { error: 'method_not_allowed' }, env)
  }
  return null
}

/**
 * Verify the caller's Supabase Auth JWT directly against Supabase GoTrue
 * (`/auth/v1/user`). Never decodes/trusts unverified JWT payloads or client body IDs.
 */
export async function verifySupabaseCaller(req: Request, env: EnvReader): Promise<AuthUser | null> {
  const authHeader = req.headers.get('Authorization') ?? ''
  if (!authHeader.startsWith('Bearer ')) return null
  const jwt = authHeader.slice(7).trim()
  if (!jwt || jwt.length > 4096) return null

  const supabaseUrl = (env('SUPABASE_URL') ?? '').replace(/\/+$/, '')
  const apikey = (req.headers.get('apikey') ?? env('SUPABASE_ANON_KEY') ?? '').trim()
  if (!supabaseUrl || !apikey) return null

  try {
    const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey,
        Authorization: `Bearer ${jwt}`,
      },
    })
    if (!res.ok) return null
    const user = (await res.json()) as { id?: string } | null
    if (!user?.id || !UUID_RE.test(user.id)) return null
    return { id: user.id.toLowerCase(), jwt, apikey }
  } catch {
    return null
  }
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

function parseUnverifiedJwtRole(token: string): string | null {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const norm = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4))
    const payload = JSON.parse(atob(norm + pad)) as { role?: unknown }
    return typeof payload?.role === 'string' ? payload.role : null
  } catch {
    return null
  }
}

async function verifyAnonJwtWithProjectGateway(token: string, env: EnvReader): Promise<boolean> {
  if (parseUnverifiedJwtRole(token) !== 'anon') return false
  const supabaseUrl = (env('SUPABASE_URL') ?? '').replace(/\/+$/, '')
  if (!supabaseUrl) return false
  try {
    // Public directory table HEAD/GET verifies both `apikey` and Bearer JWT
    // signature at Supabase gateway; role === 'anon' above blocks service_role.
    const res = await fetch(`${supabaseUrl}/rest/v1/colleges?select=id&limit=1`, {
      method: 'GET',
      headers: {
        apikey: token,
        Authorization: `Bearer ${token}`,
      },
    })
    return res.ok
  } catch {
    return false
  }
}

function isConfiguredAnonOrPublishable(candidate: string, env: EnvReader): boolean {
  if (!candidate) return false
  const anonKey = (env('SUPABASE_ANON_KEY') ?? '').trim()
  if (anonKey && timingSafeEqualStr(candidate, anonKey)) return true
  const pubRaw = (env('SUPABASE_PUBLISHABLE_KEYS') ?? '').trim()
  if (pubRaw) {
    for (const part of pubRaw.split(',').map(s => s.trim()).filter(Boolean)) {
      if (timingSafeEqualStr(candidate, part)) return true
    }
  }
  return false
}

/**
 * Authenticates media delivery callers (`get-media-url`):
 *   - Signed-in members sending `Authorization: Bearer <user_jwt>` are verified
 *     against GoTrue (`/auth/v1/user`). Invalid/tampered user JWTs fail with null.
 *   - Unauthenticated visitors browsing public CAMPUS feeds without a session
 *     (no Authorization header, or `Authorization: Bearer <anon_key>`) must
 *     present a project-verified `anon` / publishable key and resolve as
 *     `{ role: 'anon', id: null }`. `service_role` tokens are never accepted.
 */
export async function verifyMediaViewer(req: Request, env: EnvReader): Promise<MediaCaller | null> {
  const anonKey = (env('SUPABASE_ANON_KEY') ?? '').trim()
  const authHeader = (req.headers.get('Authorization') ?? '').trim()
  const headerApikey = (req.headers.get('apikey') ?? '').trim()

  if (authHeader) {
    if (!authHeader.startsWith('Bearer ')) return null
    const token = authHeader.slice(7).trim()
    if (!token || token.length > 4096) return null

    if (isConfiguredAnonOrPublishable(token, env)) {
      if (headerApikey && !isConfiguredAnonOrPublishable(headerApikey, env) && !(await verifyAnonJwtWithProjectGateway(headerApikey, env))) {
        return null
      }
      return { role: 'anon', id: null, jwt: anonKey || token, apikey: headerApikey || anonKey || token }
    }

    const user = await verifySupabaseCaller(req, env)
    if (user) {
      return { role: 'authenticated', id: user.id, jwt: user.jwt, apikey: user.apikey }
    }

    if (await verifyAnonJwtWithProjectGateway(token, env)) {
      if (headerApikey && !isConfiguredAnonOrPublishable(headerApikey, env) && !(await verifyAnonJwtWithProjectGateway(headerApikey, env))) {
        return null
      }
      return { role: 'anon', id: null, jwt: token, apikey: headerApikey || token }
    }

    return null
  }

  if (!headerApikey) return null
  if (isConfiguredAnonOrPublishable(headerApikey, env)) {
    return { role: 'anon', id: null, jwt: anonKey || headerApikey, apikey: headerApikey }
  }
  if (await verifyAnonJwtWithProjectGateway(headerApikey, env)) {
    return { role: 'anon', id: null, jwt: headerApikey, apikey: headerApikey }
  }
  return null
}

/**
 * Rate-limit key helper: bounds signed-in users by user UUID and anonymous
 * visitors by client IP so neither can exhaust signing capacity.
 */
export function clientRateKey(req: Request, caller: MediaCaller, prefix: string): string {
  if (caller.role === 'authenticated' && caller.id) {
    return `${prefix}:user:${caller.id}`
  }
  const cfIp = (req.headers.get('cf-connecting-ip') ?? '').trim()
  const xff = (req.headers.get('x-forwarded-for') ?? '').split(',')[0]?.trim() ?? ''
  const rawIp = (cfIp || xff || 'unknown').slice(0, 64)
  return `${prefix}:anon:${rawIp}`
}

export async function parseJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = await req.json()
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    return raw as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * Bounded per-isolate sliding-window rate limiter.
 * Prevents runaway mint/presign loops per user while bounding memory.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, number[]>()
  private readonly maxBuckets = 2000

  allow(key: string, maxRequests: number, windowMs: number, nowMs = Date.now()): boolean {
    const cutoff = nowMs - windowMs
    const prev = this.buckets.get(key) ?? []
    const active = prev.filter(ts => ts > cutoff)
    if (active.length >= maxRequests) {
      this.buckets.set(key, active)
      return false
    }
    active.push(nowMs)
    this.buckets.set(key, active)
    if (this.buckets.size > this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value
      if (oldestKey !== undefined) this.buckets.delete(oldestKey)
    }
    return true
  }
}

export function normalizeAudience(raw: unknown): 'public' | 'college' | null {
  if (raw === undefined || raw === null || raw === '') return 'public'
  if (raw === 'public' || raw === 'college') return raw
  return null
}

const SAFE_EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
}

/**
 * Verifies under the caller's own Supabase JWT/RLS that `caller` is an active
 * member of `conversationId` before issuing chat upload credentials.
 */
export async function verifyConversationMember(
  caller: AuthUser,
  env: EnvReader,
  conversationId: string,
): Promise<boolean> {
  if (!UUID_RE.test(conversationId)) return false
  const supabaseUrl = (env('SUPABASE_URL') ?? '').replace(/\/+$/, '')
  if (!supabaseUrl) return false
  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/conversations?id=eq.${encodeURIComponent(conversationId)}&select=id&limit=1`,
      {
        method: 'GET',
        headers: {
          apikey: caller.apikey,
          Authorization: `Bearer ${caller.jwt}`,
          Accept: 'application/json',
        },
      },
    )
    if (!res.ok) return false
    const rows = (await res.json().catch(() => [])) as Array<{ id?: string }>
    return Array.isArray(rows) && rows.length > 0 && typeof rows[0]?.id === 'string'
  } catch {
    return false
  }
}

export function extensionForMime(mime: string, suppliedFileName?: string): string {
  const fromMime = SAFE_EXT_BY_MIME[mime.toLowerCase()]
  if (fromMime) return fromMime
  const cleanName = (suppliedFileName ?? '').trim().toLowerCase()
  const dot = cleanName.lastIndexOf('.')
  if (dot > 0) {
    const ext = cleanName.slice(dot + 1).replace(/[^a-z0-9]/g, '')
    if (ext && ext.length <= 6) return ext
  }
  return 'bin'
}

export function sanitizePositiveInt(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  const rounded = Math.floor(raw)
  return rounded > 0 ? rounded : null
}

export function parseEnvInt(env: EnvReader, key: string, fallback: number, min: number, max: number): number {
  const raw = env(key)
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

export function hasTraversal(value: string): boolean {
  if (!value || value.includes('\0') || value.includes('\\') || value.includes('\n') || value.includes('\r')) {
    return true
  }
  let decoded = value
  try {
    decoded = decodeURIComponent(value)
  } catch {
    return true
  }
  return decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')
}
