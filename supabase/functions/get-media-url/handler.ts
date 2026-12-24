import { presignB2Url, signImageKitDeliveryUrl } from '../_shared/mediaCrypto.ts'
import { fetchWithTimeout } from '../_shared/boundedRequest.ts'
import {
  type AuthUser,
  type EnvReader,
  type MediaCaller,
  type MediaViewerVerifier,
  RateLimiter,
  type RequestIpMeta,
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

  const rpcRes = await fetchWithTimeout(
    fetch,
    `${supabaseUrl}/rest/v1/rpc/authorize_media_access`,
    {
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
      redirect: 'error',
    },
    5_000,
    256 * 1024,
  )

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

    const res = await fetchWithTimeout(
      fetch,
      `${supabaseUrl}/rest/v1/posts?${qp.toString()}`,
      {
        method: 'GET',
        headers: {
          apikey: params.caller.apikey,
          Authorization: `Bearer ${params.caller.jwt}`,
          Accept: 'application/json',
        },
        redirect: 'error',
      },
      5_000,
      512 * 1024,
    )
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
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
    const res = await fetchWithTimeout(
      fetch,
      `${supabaseUrl}/rest/v1/rpc/authorize_chat_media_access`,
      {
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
        redirect: 'error',
      },
      5_000,
      256 * 1024,
    )
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return { allowed: false, viewOnce: false }
    }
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

const MAX_BATCH_ITEMS = 12

type SingleItemSuccess = {
  ok: true
  status: 200
  provider: 'imagekit' | 'b2'
  mediaUrl: string
  url: string
  expiresIn: number
  expiresAt: number
  viewOnce?: boolean
}

type SingleItemFailure = {
  ok: false
  status: 400 | 404 | 500
  mediaUrl: string
  error: string
}

type SingleItemOutcome = SingleItemSuccess | SingleItemFailure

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

  return async function handleGetMediaUrl(req: Request, requestMeta?: RequestIpMeta): Promise<Response> {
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

    const body = await parseJsonBody(req)
    if (!body) {
      if (!rateLimiter.allow(clientRateKey(req, caller, 'media-get', env, requestMeta), maxPerMin, 60_000, nowMs())) {
        return jsonResponse(429, { error: 'rate_limited' }, env, { 'Retry-After': '60' })
      }
      return jsonResponse(400, { error: 'bad_json' }, env)
    }

    const isBatch = body.items !== undefined
    if (isBatch) {
      if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_BATCH_ITEMS) {
        if (!rateLimiter.allow(clientRateKey(req, caller, 'media-get', env, requestMeta), maxPerMin, 60_000, nowMs())) {
          return jsonResponse(429, { error: 'rate_limited' }, env, { 'Retry-After': '60' })
        }
        return jsonResponse(400, { error: 'invalid_batch' }, env)
      }
      const rateKey = clientRateKey(req, caller, 'media-get', env, requestMeta)
      const nowTick = nowMs()
      for (let i = 0; i < body.items.length; i++) {
        if (!rateLimiter.allow(rateKey, maxPerMin, 60_000, nowTick)) {
          return jsonResponse(429, { error: 'rate_limited' }, env, { 'Retry-After': '60' })
        }
      }
    } else if (!rateLimiter.allow(clientRateKey(req, caller, 'media-get', env, requestMeta), maxPerMin, 60_000, nowMs())) {
      return jsonResponse(429, { error: 'rate_limited' }, env, { 'Retry-After': '60' })
    }

    const defaultTtlSeconds = parseEnvInt(env, 'MEDIA_SIGNED_URL_TTL_S', 900, 60, 3600)
    const now = nowMs()
    const nowSec = Math.floor(now / 1000)

    const ikEndpoint = (env('IMAGEKIT_URL_ENDPOINT') ?? '').trim().replace(/\/+$/, '')
    const ikPrivateKey = (env('IMAGEKIT_PRIVATE_KEY') ?? '').trim()
    const b2Endpoint = (env('B2_ENDPOINT') ?? '').trim().replace(/\/+$/, '')
    const b2Region = (env('B2_REGION') ?? '').trim()
    const b2KeyId = (env('B2_KEY_ID') ?? '').trim()
    const b2AppKey = (env('B2_APPLICATION_KEY') ?? '').trim()
    const b2PrivateBucket = (env('B2_PRIVATE_BUCKET_NAME') ?? env('B2_BUCKET_NAME') ?? '').trim()
    const ikParsed = ikEndpoint ? normalizeUrlOriginAndPath(ikEndpoint) : null
    const normalizedB2 = b2Endpoint ? (b2Endpoint.startsWith('http') ? b2Endpoint : `https://${b2Endpoint}`) : ''
    const b2Parsed = normalizedB2 ? normalizeUrlOriginAndPath(normalizedB2) : null

    const signOneItem = async (rawItem: unknown): Promise<SingleItemOutcome> => {
      const item = (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem))
        ? (rawItem as Record<string, unknown>)
        : {}
      const rawMediaUrl = typeof item.mediaUrl === 'string' ? item.mediaUrl.trim() : ''
      if (!rawMediaUrl || rawMediaUrl.length > 1024 || hasTraversal(rawMediaUrl)) {
        return { ok: false, status: 400, mediaUrl: rawMediaUrl, error: 'invalid_media_url' }
      }

      let postId: string | null = null
      if (item.postId !== undefined && item.postId !== null && item.postId !== '') {
        if (typeof item.postId !== 'string' || !UUID_RE.test(item.postId.trim())) {
          return { ok: false, status: 400, mediaUrl: rawMediaUrl, error: 'invalid_post_id' }
        }
        postId = item.postId.trim().toLowerCase()
      }

      let chatMessageId: string | null = null
      if (item.chatMessageId !== undefined && item.chatMessageId !== null && item.chatMessageId !== '') {
        if (typeof item.chatMessageId !== 'string' || !UUID_RE.test(item.chatMessageId.trim())) {
          return { ok: false, status: 400, mediaUrl: rawMediaUrl, error: 'invalid_message_id' }
        }
        chatMessageId = item.chatMessageId.trim().toLowerCase()
      }

      const transformPrefix = buildSafeImageKitTransform(item.transform)
      if (transformPrefix === null) {
        return { ok: false, status: 400, mediaUrl: rawMediaUrl, error: 'invalid_transform' }
      }

      const requestedTtl = sanitizePositiveInt(item.ttlSeconds)
      const ttlSeconds = requestedTtl !== null
        ? Math.max(60, Math.min(defaultTtlSeconds, requestedTtl))
        : defaultTtlSeconds

      const targetUrlParsed = normalizeUrlOriginAndPath(rawMediaUrl)
      if (!targetUrlParsed) {
        return { ok: false, status: 400, mediaUrl: rawMediaUrl, error: 'invalid_media_url' }
      }
      const cleanCanonicalUrl = `${targetUrlParsed.origin}${targetUrlParsed.pathname}`

      // 1) ImageKit restricted media: `/campus/restricted/(posts|thumbs)/...` or `/campus/restricted/chat/...`
      if (ikEndpoint && ikParsed && targetUrlParsed.origin === ikParsed.origin) {
        if (caller.role !== 'authenticated' || !caller.id) {
          return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
        }
        const prefixWithSlash = ikParsed.pathname ? `${ikParsed.pathname}/` : '/'
        if (!targetUrlParsed.pathname.startsWith(prefixWithSlash)) {
          return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
        }
        const relativePath = targetUrlParsed.pathname.slice(prefixWithSlash.length)
        const ikPostMatch = IK_RESTRICTED_RE.exec(relativePath)
        const ikChatMatch = IK_CHAT_RE.exec(relativePath)
        if (!ikPostMatch && !ikChatMatch) {
          return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
        }
        if (!ikPrivateKey) {
          return { ok: false, status: 500, mediaUrl: rawMediaUrl, error: 'server_misconfigured' }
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
            return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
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
              return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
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
        return {
          ok: true,
          status: 200,
          provider: 'imagekit',
          mediaUrl: rawMediaUrl,
          url: signed.url,
          expiresIn: signed.expiresIn,
          expiresAt: signed.expiresAt,
          ...(ikChatMatch ? { viewOnce: isViewOnce } : {}),
        }
      }

      // 2) Single private Backblaze B2 bucket (handles posts AND chat videos/files)
      if (b2Endpoint && b2PrivateBucket && b2Parsed && targetUrlParsed.origin === b2Parsed.origin) {
        const bucketPrefix = `/${b2PrivateBucket}/`
        if (!targetUrlParsed.pathname.startsWith(bucketPrefix)) {
          return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
        }
        const objectKey = targetUrlParsed.pathname.slice(bucketPrefix.length)
        const b2PostMatch = B2_PRIVATE_OBJECT_RE.exec(objectKey)
        const b2ChatMatch = B2_CHAT_OBJECT_RE.exec(objectKey)
        if (!b2PostMatch && !b2ChatMatch) {
          return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
        }
        if (!b2Region || !b2KeyId || !b2AppKey) {
          return { ok: false, status: 500, mediaUrl: rawMediaUrl, error: 'server_misconfigured' }
        }

        let effectiveTtl = ttlSeconds
        let isViewOnce = false
        if (b2ChatMatch) {
          if (caller.role !== 'authenticated' || !caller.id) {
            return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
          }
          const authz = await lookupChatMedia({
            caller,
            env,
            canonicalUrl: cleanCanonicalUrl,
            messageId: chatMessageId,
          })
          if (!authz.allowed) {
            return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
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
            return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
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
        return {
          ok: true,
          status: 200,
          provider: 'b2',
          mediaUrl: rawMediaUrl,
          url: presigned.url,
          expiresIn: presigned.expiresIn,
          expiresAt: presigned.expiresAt,
          ...(b2ChatMatch ? { viewOnce: isViewOnce } : {}),
        }
      }

      // Uniform 404 for unknown hosts or unconfigured origins — never act as an open signer
      return { ok: false, status: 404, mediaUrl: rawMediaUrl, error: 'not_available' }
    }

    if (isBatch) {
      const outcomes = await Promise.all((body.items as unknown[]).map(signOneItem))
      return jsonResponse(200, {
        ok: true,
        results: outcomes.map(o => o.ok
          ? {
              mediaUrl: o.mediaUrl,
              ok: true,
              provider: o.provider,
              url: o.url,
              expiresIn: o.expiresIn,
              expiresAt: o.expiresAt,
              ...(o.viewOnce !== undefined ? { viewOnce: o.viewOnce } : {}),
            }
          : {
              mediaUrl: o.mediaUrl,
              ok: false,
              error: o.error,
            }),
      }, env)
    }

    const single = await signOneItem(body)
    if (!single.ok) {
      return jsonResponse(single.status, { error: single.error }, env)
    }
    return jsonResponse(200, {
      ok: true,
      provider: single.provider,
      url: single.url,
      expiresIn: single.expiresIn,
      expiresAt: single.expiresAt,
      ...(single.viewOnce !== undefined ? { viewOnce: single.viewOnce } : {}),
    }, env)
  }
}
