import { presignB2Url, signImageKitDeliveryUrl } from '../_shared/mediaCrypto.ts'
import {
  type AuthUser,
  type EnvReader,
  type MediaCaller,
  type MediaViewerVerifier,
  RateLimiter,
  UUID_RE,
  clientRateKey,
  handlePreflight,
  hasTraversal,
  jsonResponse,
  parseEnvInt,
  parseJsonBody,
  sanitizePositiveInt,
  verifyMediaViewer,
} from '../_shared/mediaSecurity.ts'

type PostAuthRow = {
  id: string
  media_urls?: string[] | null
  thumbnail_url?: string | null
}

export type PostLookupFn = (params: {
  caller: MediaCaller
  env: EnvReader
  canonicalUrl: string
  postId: string | null
}) => Promise<PostAuthRow | null>

export type ChatAuthResult = {
  allowed: boolean
  viewOnce: boolean
}

export type ChatMediaLookupFn = (params: {
  caller: MediaCaller
  env: EnvReader
  canonicalUrl: string
  messageId: string | null
}) => Promise<ChatAuthResult>

const IK_RESTRICTED_RE = /^campus\/restricted\/(?:posts|thumbs)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[a-z0-9._-]+$/i
const IK_CHAT_RE = /^campus\/restricted\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[a-z0-9._-]+$/i
const B2_PRIVATE_OBJECT_RE = /^posts\/(college|public)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[a-z0-9._-]+$/i
const B2_CHAT_OBJECT_RE = /^chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[a-z0-9._-]+$/i

function normalizeUrlOriginAndPath(raw: string): { origin: string; pathname: string } | null {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    return {
      origin: u.origin.toLowerCase(),
      pathname: u.pathname.replace(/\/+$/, ''),
    }
  } catch {
    return null
  }
}

/**
 * Authorizes media access using the CALLER'S OWN token (user JWT or verified
 * `SUPABASE_ANON_KEY`):
 *   1. Prefers migration 0081's `authorize_media_access(p_canonical_url, p_post_id)`
 *      RPC, which enforces active `is_published` state, `post_visible_to` (0049),
 *      `author_hidden` (0043), community privacy (0016a), and `user_blocks` / `user_mutes`.
 *   2. Falls back cleanly to `GET /rest/v1/posts` under caller JWT/RLS ONLY when
 *      migration 0081 has not been applied yet (404 / PGRST202).
 */
export async function defaultPostLookup(params: {
  caller: MediaCaller | AuthUser
  env: EnvReader
  canonicalUrl: string
  postId: string | null
}): Promise<PostAuthRow | null> {
  const supabaseUrl = (params.env('SUPABASE_URL') ?? '').replace(/\/+$/, '')
  if (!supabaseUrl) return null

  const rpcRes = await fetch(`${supabaseUrl}/rest/v1/rpc/authorize_media_access`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: params.caller.apikey,
      Authorization: `Bearer ${params.caller.jwt}`,
      Accept: 'application/json',
    },
    body: JSON.stringify({
      p_canonical_url: params.canonicalUrl,
      p_post_id: params.postId,
    }),
  })

  if (rpcRes.ok) {
    const allowed = await rpcRes.json().catch(() => false)
    if (allowed === true) {
      return {
        id: params.postId ?? 'authorized',
        media_urls: [params.canonicalUrl],
      }
    }
    return null
  }

  // Only fall back to REST posts query if migration 0081 RPC is not yet deployed.
  const rpcErrBody = await rpcRes.text().catch(() => '')
  const rpcMissing = rpcRes.status === 404 || /PGRST202|Could not find the function/i.test(rpcErrBody)
  if (!rpcMissing) {
    return null
  }

  const runQuery = async (includeThumb: boolean): Promise<{ ok: boolean; status: number; rows: PostAuthRow[] }> => {
    const selectCols = includeThumb ? 'id,media_urls,thumbnail_url' : 'id,media_urls'
    const qp = new URLSearchParams()
    qp.set('select', selectCols)
    qp.set('is_published', 'eq.true')
    qp.set('limit', '1')
    if (params.postId) {
      qp.set('id', `eq.${params.postId}`)
    }
    if (includeThumb) {
      const escaped = params.canonicalUrl.replace(/"/g, '\\"')
      qp.set('or', `(media_urls.cs.{"${escaped}"},thumbnail_url.eq."${escaped}")`)
    } else {
      const escaped = params.canonicalUrl.replace(/"/g, '\\"')
      qp.set('media_urls', `cs.{"${escaped}"}`)
    }

    const res = await fetch(`${supabaseUrl}/rest/v1/posts?${qp.toString()}`, {
      method: 'GET',
      headers: {
        apikey: params.caller.apikey,
        Authorization: `Bearer ${params.caller.jwt}`,
        Accept: 'application/json',
      },
    })
    if (!res.ok) {
      return { ok: false, status: res.status, rows: [] }
    }
    const rows = (await res.json().catch(() => [])) as PostAuthRow[]
    return { ok: true, status: res.status, rows: Array.isArray(rows) ? rows : [] }
  }

  let attempt = await runQuery(true)
  if (!attempt.ok && attempt.status === 400) {
    attempt = await runQuery(false)
  }
  if (!attempt.ok || attempt.rows.length === 0) return null

  const row = attempt.rows[0]
  const inMedia = Array.isArray(row.media_urls) && row.media_urls.includes(params.canonicalUrl)
  const isThumb = typeof row.thumbnail_url === 'string' && row.thumbnail_url === params.canonicalUrl
  if (!inMedia && !isThumb) return null
  return row
}

function buildSafeImageKitTransform(raw: unknown): string | null {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const t = raw as Record<string, unknown>
  const parts: string[] = []
  if (t.width !== undefined) {
    if (typeof t.width !== 'number' || !Number.isFinite(t.width)) return null
    const w = Math.floor(t.width)
    if (w < 40 || w > 1600) return null
    parts.push(`w-${w}`)
  }
  if (t.quality !== undefined) {
    if (typeof t.quality !== 'number' || !Number.isFinite(t.quality)) return null
    const q = Math.floor(t.quality)
    if (q < 10 || q > 95) return null
    parts.push(`q-${q}`)
  }
  if (t.format === 'auto') {
    parts.push('f-auto')
  }
  return parts.length ? `tr:${parts.join(',')}` : ''
}

export async function defaultChatLookup(params: {
  caller: MediaCaller | AuthUser
  env: EnvReader
  canonicalUrl: string
  messageId: string | null
}): Promise<ChatAuthResult> {
  const supabaseUrl = (params.env('SUPABASE_URL') ?? '').replace(/\/+$/, '')
  if (!supabaseUrl) return { allowed: false, viewOnce: false }

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/rpc/authorize_chat_media_access`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: params.caller.apikey,
        Authorization: `Bearer ${params.caller.jwt}`,
        Accept: 'application/json',
      },
      body: JSON.stringify({
        p_path: params.canonicalUrl,
        p_message_id: params.messageId,
      }),
    })
    if (!res.ok) return { allowed: false, viewOnce: false }
    const data = (await res.json().catch(() => null)) as { allowed?: unknown; view_once?: unknown } | null
    return {
      allowed: data?.allowed === true,
      viewOnce: data?.view_once === true,
    }
  } catch {
    return { allowed: false, viewOnce: false }
  }
}

export type GetMediaUrlDeps = {
  env: EnvReader
  verifyAuth?: MediaViewerVerifier
  lookupPost?: PostLookupFn
  lookupChatMedia?: ChatMediaLookupFn
  rateLimiter?: RateLimiter
  nowMs?: () => number
}

function normalizeCaller(raw: AuthUser | MediaCaller): MediaCaller {
  if ('role' in raw && (raw.role === 'authenticated' || raw.role === 'anon')) {
    return raw
  }
  return {
    role: 'authenticated',
    id: raw.id,
    jwt: raw.jwt,
    apikey: raw.apikey,
  }
}

export function createGetMediaUrlHandler(deps: GetMediaUrlDeps) {
  const {
    env,
    verifyAuth = verifyMediaViewer,
    lookupPost = defaultPostLookup,
    lookupChatMedia = defaultChatLookup,
    rateLimiter = new RateLimiter(),
    nowMs = () => Date.now(),
  } = deps

  return async function handleGetMediaUrl(req: Request): Promise<Response> {
    const preflight = handlePreflight(req, env)
    if (preflight) return preflight

    const verified = await verifyAuth(req, env)
    if (!verified) {
      return jsonResponse(401, { error: 'unauthorized' }, env)
    }
    const caller = normalizeCaller(verified)

    const limitKey = caller.role === 'anon'
      ? 'MEDIA_ANON_RATE_LIMIT_PER_MIN'
      : 'MEDIA_SIGN_RATE_LIMIT_PER_MIN'
    const defaultLimit = caller.role === 'anon' ? 60 : 180
    const maxPerMin = parseEnvInt(env, limitKey, defaultLimit, 10, 1000)
    if (!rateLimiter.allow(clientRateKey(req, caller, 'media-get'), maxPerMin, 60_000, nowMs())) {
      return jsonResponse(429, { error: 'rate_limited' }, env, { 'Retry-After': '60' })
    }

    const body = await parseJsonBody(req)
    if (!body) {
      return jsonResponse(400, { error: 'bad_json' }, env)
    }

    const rawMediaUrl = typeof body.mediaUrl === 'string' ? body.mediaUrl.trim() : ''
    if (!rawMediaUrl || rawMediaUrl.length > 1024 || hasTraversal(rawMediaUrl)) {
      return jsonResponse(400, { error: 'invalid_media_url' }, env)
    }

    let postId: string | null = null
    if (body.postId !== undefined && body.postId !== null && body.postId !== '') {
      if (typeof body.postId !== 'string' || !UUID_RE.test(body.postId.trim())) {
        return jsonResponse(400, { error: 'invalid_post_id' }, env)
      }
      postId = body.postId.trim().toLowerCase()
    }

    let chatMessageId: string | null = null
    if (body.chatMessageId !== undefined && body.chatMessageId !== null && body.chatMessageId !== '') {
      if (typeof body.chatMessageId !== 'string' || !UUID_RE.test(body.chatMessageId.trim())) {
        return jsonResponse(400, { error: 'invalid_message_id' }, env)
      }
      chatMessageId = body.chatMessageId.trim().toLowerCase()
    }

    const transformPrefix = buildSafeImageKitTransform(body.transform)
    if (transformPrefix === null) {
      return jsonResponse(400, { error: 'invalid_transform' }, env)
    }

    const defaultTtlSeconds = parseEnvInt(env, 'MEDIA_SIGNED_URL_TTL_S', 900, 60, 3600)
    const requestedTtl = sanitizePositiveInt(body.ttlSeconds)
    const ttlSeconds = requestedTtl !== null
      ? Math.max(60, Math.min(defaultTtlSeconds, requestedTtl))
      : defaultTtlSeconds
    const now = nowMs()
    const nowSec = Math.floor(now / 1000)

    const ikEndpoint = (env('IMAGEKIT_URL_ENDPOINT') ?? '').trim().replace(/\/+$/, '')
    const ikPrivateKey = (env('IMAGEKIT_PRIVATE_KEY') ?? '').trim()
    const b2Endpoint = (env('B2_ENDPOINT') ?? '').trim().replace(/\/+$/, '')
    const b2Region = (env('B2_REGION') ?? '').trim()
    const b2KeyId = (env('B2_KEY_ID') ?? '').trim()
    const b2AppKey = (env('B2_APPLICATION_KEY') ?? '').trim()
    const b2PrivateBucket = (env('B2_PRIVATE_BUCKET_NAME') ?? env('B2_BUCKET_NAME') ?? '').trim()

    const targetUrlParsed = normalizeUrlOriginAndPath(rawMediaUrl)
    if (!targetUrlParsed) {
      return jsonResponse(400, { error: 'invalid_media_url' }, env)
    }
    const cleanCanonicalUrl = `${targetUrlParsed.origin}${targetUrlParsed.pathname}`

    // 1) ImageKit restricted media: `/campus/restricted/(posts|thumbs)/...` or `/campus/restricted/chat/...`
    if (ikEndpoint) {
      const ikParsed = normalizeUrlOriginAndPath(ikEndpoint)
      if (ikParsed && targetUrlParsed.origin === ikParsed.origin) {
        if (caller.role !== 'authenticated' || !caller.id) {
          // Restricted college and chat assets strictly require authenticated membership.
          return jsonResponse(404, { error: 'not_available' }, env)
        }
        const prefixWithSlash = ikParsed.pathname ? `${ikParsed.pathname}/` : '/'
        if (!targetUrlParsed.pathname.startsWith(prefixWithSlash)) {
          return jsonResponse(404, { error: 'not_available' }, env)
        }
        const relativePath = targetUrlParsed.pathname.slice(prefixWithSlash.length)
        const ikPostMatch = IK_RESTRICTED_RE.exec(relativePath)
        const ikChatMatch = IK_CHAT_RE.exec(relativePath)
        if (!ikPostMatch && !ikChatMatch) {
          return jsonResponse(404, { error: 'not_available' }, env)
        }
        if (!ikPrivateKey) {
          return jsonResponse(500, { error: 'server_misconfigured' }, env)
        }

        let effectiveTtl = ttlSeconds
        let isViewOnce = false
        if (ikChatMatch) {
          const authz = await lookupChatMedia({
            caller,
            env,
            canonicalUrl: cleanCanonicalUrl,
            messageId: chatMessageId,
          })
          if (!authz.allowed) {
            return jsonResponse(404, { error: 'not_available' }, env)
          }
          isViewOnce = authz.viewOnce
          if (isViewOnce) effectiveTtl = Math.min(effectiveTtl, 120)
        } else if (ikPostMatch) {
          const ownerUid = ikPostMatch[1].toLowerCase()
          const isDraftOwner = !postId && ownerUid === caller.id
          if (!isDraftOwner) {
            const row = await lookupPost({
              caller,
              env,
              canonicalUrl: cleanCanonicalUrl,
              postId,
            })
            if (!row) {
              return jsonResponse(404, { error: 'not_available' }, env)
            }
          }
        }

        const signPath = transformPrefix ? `${transformPrefix}/${relativePath}` : relativePath
        const signed = await signImageKitDeliveryUrl({
          urlEndpoint: ikEndpoint,
          relativePath: signPath,
          privateKey: ikPrivateKey,
          ttlSeconds: effectiveTtl,
          nowSeconds: nowSec,
        })
        return jsonResponse(200, {
          ok: true,
          provider: 'imagekit',
          url: signed.url,
          expiresIn: signed.expiresIn,
          expiresAt: signed.expiresAt,
          ...(ikChatMatch ? { viewOnce: isViewOnce } : {}),
        }, env)
      }
    }

    // 2) Single private Backblaze B2 bucket (handles posts AND chat videos/files)
    // Path prefixes are organizational only; database visibility & RLS are the authority.
    if (b2Endpoint && b2PrivateBucket) {
      const normalizedB2 = b2Endpoint.startsWith('http') ? b2Endpoint : `https://${b2Endpoint}`
      const b2Parsed = normalizeUrlOriginAndPath(normalizedB2)
      if (b2Parsed && targetUrlParsed.origin === b2Parsed.origin) {
        const bucketPrefix = `/${b2PrivateBucket}/`
        if (!targetUrlParsed.pathname.startsWith(bucketPrefix)) {
          return jsonResponse(404, { error: 'not_available' }, env)
        }
        const objectKey = targetUrlParsed.pathname.slice(bucketPrefix.length)
        const b2PostMatch = B2_PRIVATE_OBJECT_RE.exec(objectKey)
        const b2ChatMatch = B2_CHAT_OBJECT_RE.exec(objectKey)
        if (!b2PostMatch && !b2ChatMatch) {
          return jsonResponse(404, { error: 'not_available' }, env)
        }
        if (!b2Region || !b2KeyId || !b2AppKey) {
          return jsonResponse(500, { error: 'server_misconfigured' }, env)
        }

        let effectiveTtl = ttlSeconds
        let isViewOnce = false
        if (b2ChatMatch) {
          if (caller.role !== 'authenticated' || !caller.id) {
            return jsonResponse(404, { error: 'not_available' }, env)
          }
          const authz = await lookupChatMedia({
            caller,
            env,
            canonicalUrl: cleanCanonicalUrl,
            messageId: chatMessageId,
          })
          if (!authz.allowed) {
            return jsonResponse(404, { error: 'not_available' }, env)
          }
          isViewOnce = authz.viewOnce
          if (isViewOnce) effectiveTtl = Math.min(effectiveTtl, 120)
        } else {
          // Always verify an active, published, visible database post row for EVERY B2
          // video request so deleted, unpublished, hidden, or blocked posts can never
          // obtain a new signed URL — even when requested without postId or by the author.
          const row = await lookupPost({
            caller,
            env,
            canonicalUrl: cleanCanonicalUrl,
            postId,
          })
          if (!row) {
            return jsonResponse(404, { error: 'not_available' }, env)
          }
        }

        const presigned = await presignB2Url({
          method: 'GET',
          endpoint: normalizedB2,
          region: b2Region,
          accessKeyId: b2KeyId,
          secretAccessKey: b2AppKey,
          bucket: b2PrivateBucket,
          objectKey,
          expiresInSeconds: effectiveTtl,
          nowMs: now,
        })
        return jsonResponse(200, {
          ok: true,
          provider: 'b2',
          url: presigned.url,
          expiresIn: presigned.expiresIn,
          expiresAt: presigned.expiresAt,
          ...(b2ChatMatch ? { viewOnce: isViewOnce } : {}),
        }, env)
      }
    }

    // Uniform 404 for unknown hosts or unconfigured origins — never act as an open signer
    return jsonResponse(404, { error: 'not_available' }, env)
  }
}
