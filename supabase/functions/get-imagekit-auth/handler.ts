import { signImageKitUploadJwt } from '../_shared/mediaCrypto.ts'
import {
  type AuthVerifier,
  type ConversationVerifier,
  type EnvReader,
  RateLimiter,
  UUID_RE,
  extensionForMime,
  handlePreflight,
  jsonResponse,
  normalizeAudience,
  parseEnvInt,
  parseJsonBody,
  sanitizePositiveInt,
  verifyConversationMember,
  verifySupabaseCaller,
} from '../_shared/mediaSecurity.ts'

const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
])
const ALLOWED_THUMB_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
])
const ALLOWED_PURPOSES = new Set(['post', 'avatar', 'thumbnail', 'chat'])
const DEFAULT_MAX_BYTES = 15 * 1024 * 1024 // 15 MB

export type GetImageKitAuthDeps = {
  env: EnvReader
  verifyAuth?: AuthVerifier
  verifyConversation?: ConversationVerifier
  rateLimiter?: RateLimiter
  nowMs?: () => number
  randomUuid?: () => string
}

export function createGetImageKitAuthHandler(deps: GetImageKitAuthDeps) {
  const {
    env,
    verifyAuth = verifySupabaseCaller,
    verifyConversation = verifyConversationMember,
    rateLimiter = new RateLimiter(),
    nowMs = () => Date.now(),
    randomUuid = () => crypto.randomUUID(),
  } = deps

  return async function handleGetImageKitAuth(req: Request): Promise<Response> {
    const preflight = handlePreflight(req, env)
    if (preflight) return preflight

    const caller = await verifyAuth(req, env)
    if (!caller) {
      return jsonResponse(401, { error: 'unauthorized' }, env)
    }

    const maxPerMinute = parseEnvInt(env, 'IMAGEKIT_RATE_LIMIT_PER_MIN', 40, 5, 300)
    if (!rateLimiter.allow(`ik-auth:${caller.id}`, maxPerMinute, 60_000, nowMs())) {
      return jsonResponse(429, { error: 'rate_limited' }, env, { 'Retry-After': '60' })
    }

    const privateKey = (env('IMAGEKIT_PRIVATE_KEY') ?? '').trim()
    const publicKey = (env('IMAGEKIT_PUBLIC_KEY') ?? '').trim()
    const urlEndpoint = (env('IMAGEKIT_URL_ENDPOINT') ?? '').trim().replace(/\/+$/, '')
    if (!privateKey || !publicKey || !urlEndpoint) {
      return jsonResponse(500, { error: 'server_misconfigured' }, env)
    }

    let endpointHost: string
    try {
      const parsed = new URL(urlEndpoint)
      if (parsed.protocol !== 'https:') {
        return jsonResponse(500, { error: 'server_misconfigured' }, env)
      }
      endpointHost = parsed.origin + parsed.pathname.replace(/\/+$/, '')
    } catch {
      return jsonResponse(500, { error: 'server_misconfigured' }, env)
    }

    const body = await parseJsonBody(req)
    if (!body) {
      return jsonResponse(400, { error: 'bad_json' }, env)
    }

    const purpose = typeof body.purpose === 'string' && body.purpose
      ? body.purpose.trim().toLowerCase()
      : 'post'
    if (purpose === 'marketplace') {
      return jsonResponse(400, { error: 'marketplace_requires_verified_upload' }, env)
    }
    if (!ALLOWED_PURPOSES.has(purpose)) {
      return jsonResponse(400, { error: 'invalid_purpose' }, env)
    }

    const audience = normalizeAudience(body.audience)
    if (!audience) {
      return jsonResponse(400, { error: 'invalid_audience' }, env)
    }
    if (purpose === 'avatar' && audience === 'college') {
      return jsonResponse(400, { error: 'invalid_audience_for_avatar' }, env)
    }

    const contentType = typeof body.contentType === 'string'
      ? body.contentType.trim().toLowerCase()
      : ''
    const mimeSet = purpose === 'thumbnail' ? ALLOWED_THUMB_MIMES : ALLOWED_IMAGE_MIMES
    if (!contentType || !mimeSet.has(contentType)) {
      return jsonResponse(415, { error: 'unsupported_media_type' }, env)
    }

    const fileSize = sanitizePositiveInt(body.fileSize)
    if (fileSize === null) {
      return jsonResponse(400, { error: 'invalid_file_size' }, env)
    }
    const maxBytes = parseEnvInt(
      env,
      'IMAGEKIT_MAX_UPLOAD_BYTES',
      DEFAULT_MAX_BYTES,
      1024,
      50 * 1024 * 1024,
    )
    if (fileSize > maxBytes) {
      return jsonResponse(413, { error: 'file_too_large', maxBytes }, env)
    }

    const isChat = purpose === 'chat'
    let conversationId: string | null = null
    if (isChat) {
      const rawConv = typeof body.conversationId === 'string' ? body.conversationId.trim().toLowerCase() : ''
      if (!UUID_RE.test(rawConv)) {
        return jsonResponse(400, { error: 'invalid_conversation_id' }, env)
      }
      if (!(await verifyConversation(caller, env, rawConv))) {
        return jsonResponse(403, { error: 'forbidden_conversation' }, env)
      }
      conversationId = rawConv
    }

    const effectiveAudience = isChat ? 'college' : audience
    const isPrivateFile = effectiveAudience === 'college'
    const ext = extensionForMime(
      contentType,
      typeof body.fileName === 'string' ? body.fileName : undefined,
    )
    const id = randomUuid().toLowerCase()
    const folder = isChat
      ? `/campus/restricted/chat/${conversationId}`
      : `/campus/${isPrivateFile ? 'restricted' : 'public'}/${purpose === 'avatar' ? 'avatars' : purpose === 'thumbnail' ? 'thumbs' : 'posts'}/${caller.id}`
    const fileName = isChat ? `${caller.id}-${id}.${ext}` : `${purpose}-${id}.${ext}`

    const ttlSeconds = parseEnvInt(env, 'IMAGEKIT_UPLOAD_TTL_S', 300, 60, 1800)
    const nowSec = Math.floor(nowMs() / 1000)

    // Upload API v2 HS256 JWT cryptographically binds folder, fileName,
    // isPrivateFile, and useUniqueFileName so clients cannot tamper with
    // audience privacy settings or overwrite another member's folder.
    const signed = await signImageKitUploadJwt({
      privateKey,
      publicKey,
      fileName,
      folder,
      isPrivateFile,
      useUniqueFileName: false,
      ttlSeconds,
      nowSeconds: nowSec,
    })

    const canonicalUrl = `${endpointHost}${folder}/${fileName}`

    return jsonResponse(200, {
      ok: true,
      apiVersion: 'v2',
      uploadEndpoint: 'https://upload.imagekit.io/api/v2/files/upload',
      token: signed.token,
      expire: signed.exp,
      expiresIn: ttlSeconds,
      publicKey,
      urlEndpoint: endpointHost,
      folder,
      fileName,
      isPrivateFile,
      useUniqueFileName: false,
      audience: effectiveAudience,
      canonicalUrl,
    }, env)
  }
}
