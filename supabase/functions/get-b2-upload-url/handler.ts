import { presignB2Url } from '../_shared/mediaCrypto.ts'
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

const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
])
const ALLOWED_CHAT_B2_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/webm',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'application/pdf',
  'text/plain',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
])
const ALLOWED_PURPOSES = new Set(['post', 'chat'])
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024 // 50 MB default reel limit
const DEFAULT_CHAT_MAX_BYTES = 25 * 1024 * 1024 // matches 0078 25 MB chat limit
const DEFAULT_PUT_TTL_S = 300 // 5 minutes

export type GetB2UploadUrlDeps = {
  env: EnvReader
  verifyAuth?: AuthVerifier
  verifyConversation?: ConversationVerifier
  rateLimiter?: RateLimiter
  nowMs?: () => number
  randomUuid?: () => string
}

export function createGetB2UploadUrlHandler(deps: GetB2UploadUrlDeps) {
  const {
    env,
    verifyAuth = verifySupabaseCaller,
    verifyConversation = verifyConversationMember,
    rateLimiter = new RateLimiter(),
    nowMs = () => Date.now(),
    randomUuid = () => crypto.randomUUID(),
  } = deps

  return async function handleGetB2UploadUrl(req: Request): Promise<Response> {
    const preflight = handlePreflight(req, env)
    if (preflight) return preflight

    const caller = await verifyAuth(req, env)
    if (!caller) {
      return jsonResponse(401, { error: 'unauthorized' }, env)
    }

    const maxPerMinute = parseEnvInt(env, 'B2_RATE_LIMIT_PER_MIN', 20, 3, 200)
    if (!rateLimiter.allow(`b2-put:${caller.id}`, maxPerMinute, 60_000, nowMs())) {
      return jsonResponse(429, { error: 'rate_limited' }, env, { 'Retry-After': '60' })
    }

    const endpoint = (env('B2_ENDPOINT') ?? '').trim().replace(/\/+$/, '')
    const region = (env('B2_REGION') ?? '').trim()
    const keyId = (env('B2_KEY_ID') ?? '').trim()
    const applicationKey = (env('B2_APPLICATION_KEY') ?? '').trim()
    const privateBucket = (env('B2_PRIVATE_BUCKET_NAME') ?? env('B2_BUCKET_NAME') ?? '').trim()

    if (!endpoint || !region || !keyId || !applicationKey || !privateBucket) {
      return jsonResponse(500, { error: 'server_misconfigured' }, env)
    }

    const body = await parseJsonBody(req)
    if (!body) {
      return jsonResponse(400, { error: 'bad_json' }, env)
    }

    const purpose = typeof body.purpose === 'string' && body.purpose.trim()
      ? body.purpose.trim().toLowerCase()
      : 'post'
    if (!ALLOWED_PURPOSES.has(purpose)) {
      return jsonResponse(400, { error: 'invalid_purpose' }, env)
    }
    const isChat = purpose === 'chat'

    const rawFileName = typeof body.fileName === 'string' ? body.fileName.trim() : ''
    if (!rawFileName || rawFileName.length > 240) {
      return jsonResponse(400, { error: 'invalid_file_name' }, env)
    }

    const contentType = typeof body.contentType === 'string'
      ? body.contentType.trim().toLowerCase().split(';')[0].trim()
      : ''
    const mimeAllowlist = isChat ? ALLOWED_CHAT_B2_MIMES : ALLOWED_VIDEO_MIMES
    if (!contentType || !mimeAllowlist.has(contentType)) {
      return jsonResponse(415, { error: 'unsupported_media_type' }, env)
    }

    const fileSize = sanitizePositiveInt(body.fileSize)
    if (fileSize === null) {
      return jsonResponse(400, { error: 'invalid_file_size' }, env)
    }

    const configuredMaxBytes = parseEnvInt(
      env,
      'B2_MAX_UPLOAD_BYTES',
      DEFAULT_MAX_BYTES,
      1024,
      500 * 1024 * 1024,
    )
    const maxBytes = isChat
      ? Math.min(configuredMaxBytes, DEFAULT_CHAT_MAX_BYTES)
      : configuredMaxBytes
    if (fileSize > maxBytes) {
      return jsonResponse(413, { error: 'file_too_large', maxBytes }, env)
    }

    let audience = normalizeAudience(body.audience)
    if (!audience) {
      return jsonResponse(400, { error: 'invalid_audience' }, env)
    }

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
      audience = 'college'
    }

    // Single private bucket architecture:
    // Every video (posts) and chat media attachment lands inside the single
    // private B2 bucket (`isPrivate: true`). Post access is enforced per-request
    // via `authorize_media_access`; chat access via `authorize_chat_media_access`.
    const ext = extensionForMime(contentType, rawFileName)
    const objectKey = isChat
      ? `chat/${conversationId}/${caller.id}-${randomUuid().toLowerCase()}.${ext}`
      : `posts/${audience}/${caller.id}/${randomUuid().toLowerCase()}.${ext}`
    const ttlSeconds = parseEnvInt(env, 'B2_UPLOAD_TTL_S', DEFAULT_PUT_TTL_S, 60, 900)

    const presigned = await presignB2Url({
      method: 'PUT',
      endpoint,
      region,
      accessKeyId: keyId,
      secretAccessKey: applicationKey,
      bucket: privateBucket,
      objectKey,
      expiresInSeconds: ttlSeconds,
      contentType,
      nowMs: nowMs(),
    })

    const normalizedEndpoint = endpoint.startsWith('http://') || endpoint.startsWith('https://')
      ? endpoint
      : `https://${endpoint}`

    const mediaUrl = `${normalizedEndpoint}/${privateBucket}/${objectKey}`

    return jsonResponse(200, {
      ok: true,
      uploadUrl: presigned.url,
      method: 'PUT',
      requiredHeaders: {
        'Content-Type': contentType,
      },
      objectKey,
      bucket: privateBucket,
      audience,
      isPrivate: true,
      mediaUrl,
      expiresIn: presigned.expiresIn,
      expiresAt: presigned.expiresAt,
      maxBytes,
    }, env)
  }
}
