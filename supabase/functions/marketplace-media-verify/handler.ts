import {
  DEFAULT_MAX_JSON_BODY_BYTES,
  DEFAULT_MAX_MULTIPART_BODY_BYTES,
  DEFAULT_MAX_MULTIPART_PARTS,
  DEFAULT_MAX_MULTIPART_TEXT_FIELD_BYTES,
  DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES,
  UpstreamPayloadTooLargeError,
  UpstreamTimeoutError,
  fetchBoundedBytes,
  fetchWithTimeout,
  parseBoundedJson,
  parseBoundedMultipart,
} from '../_shared/boundedRequest.ts'
import {
  inspectMarketplaceImageBytes,
  MARKETPLACE_MAX_IMAGE_BYTES,
  type ImageLimits,
  type ImageValidationResult,
  type RasterDecodeFn,
} from '../_shared/imageValidation.ts'
import {
  type AuthVerifier,
  type EnvReader,
  RateLimiter,
  UUID_RE,
  handlePreflight,
  jsonResponse,
  parseEnvInt,
  verifySupabaseCaller,
} from '../_shared/mediaSecurity.ts'

const SAFE_IMAGE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}\.(jpe?g|png|webp|gif)$/i
const SUPABASE_MEDIA_PATH_RE = /^\/storage\/v1\/object\/(?:public|authenticated)\/media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/((?:marketplace\/)?[^/]+)$/i
const SUPABASE_MARKETPLACE_INTENT_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/marketplace\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp|gif)$/
const IMAGEKIT_FILE_ID_RE = /^[A-Za-z0-9._-]{4,128}$/
const PENDING_PATH_LOOKUP_PREFIX = 'pending_path_lookup:'
const EXT_ALIAS_MAP: Record<string, 'jpg' | 'png' | 'webp' | 'gif'> = {
  jpg: 'jpg',
  jpeg: 'jpg',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  png: 'png',
  'image/png': 'png',
  webp: 'webp',
  'image/webp': 'webp',
  gif: 'gif',
  'image/gif': 'gif',
}

export type BackfillDisposition =
  | 'verified_and_registered'
  | 'intentionally_skipped'
  | 'missing_object'
  | 'invalid_content'
  | 'ownership_mismatch'
  | 'provider_verification_failure'

export type MarketplaceVerifyDeps = {
  env: EnvReader
  verifyAuth?: AuthVerifier
  fetchFn?: typeof fetch
  rateLimiter?: RateLimiter
  decodeRaster?: RasterDecodeFn
  nowMs?: () => number
  randomUuid?: () => string
  requestDeadlineMs?: number
  upstreamTimeoutMs?: number
  maxConcurrentDecodes?: number
  emptyConfirmMinAgeMs?: number
  emptyConfirmMinAttempts?: number
}

export type HandlerRequestMeta = {
  remoteIp?: string | null
}

function hasUnsafeUrlChars(raw: string): boolean {
  const lower = raw.toLowerCase()
  return (
    raw.includes('?') ||
    raw.includes('#') ||
    raw.includes('@') ||
    raw.includes('%') ||
    raw.includes('\\') ||
    raw.includes('..') ||
    lower.includes('/campus/restricted/') ||
    /\s/.test(raw)
  )
}

function normalizeHttpEndpoint(raw: string | undefined): URL | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  try {
    const u = new URL(trimmed)
    if (
      u.protocol !== 'https:' &&
      !(u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))
    ) {
      return null
    }
    return u
  } catch {
    return null
  }
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

function isServiceRoleRequest(req: Request, serviceRoleKey: string): boolean {
  const auth = (req.headers.get('authorization') ?? '').trim()
  if (!auth.startsWith('Bearer ')) return false
  const token = auth.slice(7).trim()
  return Boolean(serviceRoleKey) && timingSafeEqualStr(token, serviceRoleKey)
}

function statusForValidationError(errorCode: string): number {
  if (errorCode === 'file_too_large') return 413
  if (errorCode === 'decoder_unavailable') return 503
  return 415
}

const VALID_IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/
const VALID_IPV6_RE = /^[0-9a-f:]{2,45}$/i
const ALLOWED_TRUSTED_IP_HEADERS = new Set(['cf-connecting-ip', 'x-real-ip'])

function normalizeValidatedIp(raw: string | null | undefined): string | null {
  if (!raw) return null
  const clean = raw.trim().slice(0, 64)
  if (!clean) return null
  if (VALID_IPV4_RE.test(clean)) return clean
  if (clean.includes(':') && VALID_IPV6_RE.test(clean)) return clean.toLowerCase()
  return null
}

/**
 * Resolves client IP ONLY from a verified platform boundary:
 *   1. Deno socket `remoteAddr` when available (`meta.remoteIp`), OR
 *   2. An explicit operator-configured `MARKETPLACE_TRUSTED_IP_HEADER`
 *      (`cf-connecting-ip` or `x-real-ip` ONLY when proxy-overwrite is confirmed).
 * Never blindly trusts caller-controllable `x-forwarded-for` first-hop values (`P9-04`).
 * Fails safely (`null` -> enforces per-user bucket cleanly without creating spoofable IP buckets).
 */
function extractTrustedClientIp(
  req: Request,
  env: EnvReader,
  meta?: HandlerRequestMeta,
): string | null {
  const configuredHeader = (env('MARKETPLACE_TRUSTED_IP_HEADER') ?? '').trim().toLowerCase()
  if (configuredHeader && ALLOWED_TRUSTED_IP_HEADERS.has(configuredHeader)) {
    const fromHeader = normalizeValidatedIp(req.headers.get(configuredHeader))
    if (fromHeader) return fromHeader
  }
  return normalizeValidatedIp(meta?.remoteIp)
}

export function createMarketplaceMediaVerifyHandler(deps: MarketplaceVerifyDeps) {
  const {
    env,
    verifyAuth = verifySupabaseCaller,
    fetchFn = fetch,
    rateLimiter = new RateLimiter(),
    decodeRaster,
    nowMs = () => Date.now(),
    randomUuid = () => crypto.randomUUID(),
    requestDeadlineMs = 10_000,
    upstreamTimeoutMs = 10_000,
    maxConcurrentDecodes = 8,
    emptyConfirmMinAgeMs = 120_000,
    emptyConfirmMinAttempts = 2,
  } = deps

  let activeDecodes = 0

  async function inspectWithConcurrencyGuard(
    bytes: Uint8Array,
    expectedExtension?: string | null,
    limits: ImageLimits = { maxBytes: MARKETPLACE_MAX_IMAGE_BYTES, decodeRaster },
  ): Promise<{ busy: true } | { busy: false; result: ImageValidationResult }> {
    if (activeDecodes >= maxConcurrentDecodes) {
      return { busy: true }
    }
    activeDecodes += 1
    try {
      const result = await inspectMarketplaceImageBytes(bytes, expectedExtension, limits)
      return { busy: false, result }
    } finally {
      activeDecodes = Math.max(0, activeDecodes - 1)
    }
  }

  async function callServiceRpc<T>(
    supabaseUrl: string,
    serviceRoleKey: string,
    rpcName: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: true; data: T } | { ok: false; status: number; detail: string }> {
    let res: Response
    let rawBytes: Uint8Array
    try {
      const fetched = await fetchBoundedBytes(
        fetchFn,
        `${supabaseUrl}/rest/v1/rpc/${rpcName}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: serviceRoleKey,
            Authorization: `Bearer ${serviceRoleKey}`,
          },
          body: JSON.stringify(args),
          redirect: 'error',
        },
        {
          timeoutMs: upstreamTimeoutMs,
          maxBytes: DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES,
        },
      )
      res = fetched.response
      rawBytes = fetched.bytes
    } catch (err) {
      if (err instanceof UpstreamTimeoutError) {
        return { ok: false, status: 504, detail: 'upstream_timeout' }
      }
      if (err instanceof UpstreamPayloadTooLargeError) {
        return { ok: false, status: 502, detail: 'rpc_response_too_large' }
      }
      return { ok: false, status: 502, detail: 'rpc_network_error' }
    }

    const txt = rawBytes.byteLength > 0 ? new TextDecoder().decode(rawBytes) : ''
    if (!res.ok) {
      return { ok: false, status: res.status, detail: txt || `rpc_http_${res.status}` }
    }

    try {
      const data = (txt ? JSON.parse(txt) : null) as T
      return { ok: true, data }
    } catch {
      return { ok: false, status: 502, detail: 'rpc_invalid_json' }
    }
  }

  async function fetchStorageObjectMeta(params: {
    supabaseUrl: string
    serviceRoleKey: string
    objectKey: string
  }): Promise<
    | { ok: true; exists: false }
    | {
        ok: true
        exists: true
        ownerText: string | null
        mimeType: string | null
        byteSize: number | null
        etag: string | null
      }
    | { ok: false; status: number; detail: string }
  > {
    const res = await callServiceRpc<Array<{
      object_exists: boolean
      owner_text?: string | null
      mime_type?: string | null
      byte_size?: number | null
      etag?: string | null
    }>>(
      params.supabaseUrl,
      params.serviceRoleKey,
      'admin_get_marketplace_storage_object_meta',
      { p_object_key: params.objectKey },
    )
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) {
      return { ok: false, status: !res.ok && res.status === 504 ? 504 : 502, detail: 'storage_meta_check_failed' }
    }
    const row = res.data[0]
    if (!row.object_exists) {
      return { ok: true, exists: false }
    }
    return {
      ok: true,
      exists: true,
      ownerText: typeof row.owner_text === 'string' ? row.owner_text.toLowerCase() : null,
      mimeType: typeof row.mime_type === 'string' ? row.mime_type.toLowerCase() : null,
      byteSize: typeof row.byte_size === 'number' ? row.byte_size : null,
      etag: typeof row.etag === 'string' && row.etag.trim() ? row.etag.trim() : null,
    }
  }

  async function registerVerifiedAsset(params: {
    supabaseUrl: string
    serviceRoleKey: string
    ownerId: string
    provider: 'supabase' | 'imagekit'
    objectKey: string
    canonicalUrl: string
    verifiedMime: string
    verifiedBytes: number
    verificationMethod: 'edge_proxy_magic_bytes' | 'edge_storage_inspect' | 'edge_backfill_verified'
    externalFileId?: string | null
    storageIntentId?: string | null
    expectedEtag?: string | null
    claimToken?: string | null
  }): Promise<{ ok: true; assetId: string } | { ok: false; status: number; detail: string }> {
    const rpcRes = await callServiceRpc<unknown>(
      params.supabaseUrl,
      params.serviceRoleKey,
      'admin_register_verified_marketplace_asset',
      {
        p_owner_id: params.ownerId,
        p_provider: params.provider,
        p_object_key: params.objectKey,
        p_canonical_url: params.canonicalUrl,
        p_verified_mime: params.verifiedMime,
        p_verified_bytes: params.verifiedBytes,
        p_verification_method: params.verificationMethod,
        p_external_file_id: params.externalFileId ?? null,
        p_storage_intent_id: params.storageIntentId ?? null,
        p_expected_etag: params.expectedEtag ?? null,
        p_claim_token: params.claimToken ?? null,
      },
    )
    if (!rpcRes.ok) return rpcRes
    if (typeof rpcRes.data !== 'string' || !UUID_RE.test(rpcRes.data.trim())) {
      return { ok: false, status: 502, detail: 'invalid_asset_id_response' }
    }
    return { ok: true, assetId: rpcRes.data.trim().toLowerCase() }
  }

  async function recordOrphanCleanup(params: {
    supabaseUrl: string
    serviceRoleKey: string
    ownerId: string
    externalFileId: string
    objectKey: string
    reason: string
  }): Promise<boolean> {
    const res = await callServiceRpc<unknown>(
      params.supabaseUrl,
      params.serviceRoleKey,
      'admin_record_marketplace_orphan_cleanup',
      {
        p_owner_id: params.ownerId,
        p_external_file_id: params.externalFileId,
        p_object_key: params.objectKey,
        p_reason: params.reason,
      },
    )
    return res.ok && typeof res.data === 'string'
  }

  async function attemptImageKitOrphanCleanup(params: {
    supabaseUrl: string
    serviceRoleKey: string
    ownerId: string
    externalFileId: string | null
    objectKey: string
    basicAuth: string
    reason: string
  }): Promise<{ cleaned: boolean; queued: boolean }> {
    const trimmedId = (params.externalFileId ?? '').trim()
    if (!IMAGEKIT_FILE_ID_RE.test(trimmedId)) {
      const queued = await recordOrphanCleanup({
        supabaseUrl: params.supabaseUrl,
        serviceRoleKey: params.serviceRoleKey,
        ownerId: params.ownerId,
        externalFileId: `${PENDING_PATH_LOOKUP_PREFIX}${params.objectKey}`.slice(0, 256),
        objectKey: params.objectKey,
        reason: `${params.reason}:unverified_file_id`,
      })
      return { cleaned: false, queued }
    }

    let deleted = false
    try {
      const delRes = await fetchWithTimeout(
        fetchFn,
        `https://api.imagekit.io/v1/files/${encodeURIComponent(trimmedId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Basic ${params.basicAuth}` },
          redirect: 'error',
        },
        upstreamTimeoutMs,
        64 * 1024,
      )
      await delRes.body?.cancel().catch(() => undefined)
      deleted = delRes.ok || delRes.status === 404
    } catch {
      deleted = false
    }
    if (deleted) {
      return { cleaned: true, queued: false }
    }
    const queued = await recordOrphanCleanup({
      supabaseUrl: params.supabaseUrl,
      serviceRoleKey: params.serviceRoleKey,
      ownerId: params.ownerId,
      externalFileId: trimmedId,
      objectKey: params.objectKey,
      reason: params.reason,
    })
    return { cleaned: false, queued }
  }

  async function enforceDistributedRateLimit(params: {
    supabaseUrl: string
    serviceRoleKey: string
    userId: string
    clientIp: string | null
    maxPerMinute: number
  }): Promise<'allowed' | 'rate_limited' | 'error'> {
    if (!rateLimiter.allow(`mkt-verify:${params.userId}`, params.maxPerMinute, 60_000, nowMs())) {
      return 'rate_limited'
    }
    const userLimitRes = await callServiceRpc<unknown>(
      params.supabaseUrl,
      params.serviceRoleKey,
      'consume_marketplace_rate_limit',
      {
        p_bucket: `mkt-verify:${params.userId}`,
        p_limit: params.maxPerMinute,
        p_window_seconds: 60,
      },
    )
    if (!userLimitRes.ok || typeof userLimitRes.data !== 'boolean') {
      return 'error'
    }
    if (!userLimitRes.data) {
      return 'rate_limited'
    }

    if (params.clientIp) {
      const ipLimitRes = await callServiceRpc<unknown>(
        params.supabaseUrl,
        params.serviceRoleKey,
        'consume_marketplace_rate_limit',
        {
          p_bucket: `mkt-verify-ip:${params.clientIp}`,
          p_limit: Math.min(10_000, params.maxPerMinute * 2),
          p_window_seconds: 60,
        },
      )
      if (!ipLimitRes.ok || typeof ipLimitRes.data !== 'boolean') {
        return 'error'
      }
      if (!ipLimitRes.data) {
        return 'rate_limited'
      }
    }
    return 'allowed'
  }

  return async function handleMarketplaceMediaVerify(
    req: Request,
    requestMeta?: HandlerRequestMeta,
  ): Promise<Response> {
    const preflight = handlePreflight(req, env)
    if (preflight) return preflight

    if (req.method !== 'POST') {
      return jsonResponse(405, { error: 'method_not_allowed' }, env)
    }

    const rawSupabaseUrl = (env('SUPABASE_URL') ?? '').trim().replace(/\/+$/, '')
    const supabaseEndpoint = normalizeHttpEndpoint(rawSupabaseUrl)
    const serviceRoleKey = (env('SUPABASE_SERVICE_ROLE_KEY') ?? '').trim()
    if (!supabaseEndpoint || !serviceRoleKey) {
      return jsonResponse(500, { error: 'server_misconfigured' }, env)
    }
    const supabaseOrigin = supabaseEndpoint.origin.toLowerCase()
    const reqContentType = (req.headers.get('content-type') ?? '').toLowerCase()

    // -----------------------------------------------------------------------
    // Service-role-only administrative endpoints (`backfill_verify`, `process_orphan_cleanup`)
    // -----------------------------------------------------------------------
    if (!reqContentType.includes('multipart/form-data') && isServiceRoleRequest(req, serviceRoleKey)) {
      const jsonRes = await parseBoundedJson(req, {
        maxBytes: DEFAULT_MAX_JSON_BODY_BYTES,
        deadlineMs: requestDeadlineMs,
      })
      if (!jsonRes.ok) {
        return jsonResponse(jsonRes.status, { error: jsonRes.error }, env)
      }
      const action = typeof jsonRes.data.action === 'string' ? jsonRes.data.action.trim() : ''

      // ---------------------------------------------------------------------
      // Worker 1: Lease-claimed ImageKit orphan cleanup processor (`P8-07`, `P9-02`)
      // ---------------------------------------------------------------------
      if (action === 'process_orphan_cleanup') {
        const ikPrivateKey = (env('IMAGEKIT_PRIVATE_KEY') ?? '').trim()
        if (!ikPrivateKey) {
          return jsonResponse(500, { error: 'imagekit_not_configured' }, env)
        }
        const basicAuth = btoa(`${ikPrivateKey}:`)
        const rawLimit = Number(jsonRes.data.limit ?? 50)
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50

        const claimedRes = await callServiceRpc<Array<{
          id: string
          external_file_id: string
          object_key: string
          reason: string
          attempts: number
          created_at?: string
          claim_token: string
        }>>(
          rawSupabaseUrl,
          serviceRoleKey,
          'admin_claim_pending_orphan_cleanups',
          { p_limit: limit, p_lease_seconds: 60 },
        )
        if (!claimedRes.ok || !Array.isArray(claimedRes.data)) {
          return jsonResponse(!claimedRes.ok && claimedRes.status === 504 ? 504 : 502, {
            error: 'cleanup_queue_query_failed',
          }, env)
        }

        let resolvedCount = 0
        let failedCount = 0
        const recordWorkerAttempt = async (id: string, claimToken: string, errCode: string) => {
          await callServiceRpc(rawSupabaseUrl, serviceRoleKey, 'admin_record_orphan_cleanup_attempt', {
            p_queue_id: id,
            p_claim_token: claimToken,
            p_error: errCode,
          })
        }

        for (const item of claimedRes.data) {
          if (!UUID_RE.test(String(item.claim_token ?? ''))) {
            failedCount += 1
            continue
          }
          let targetIds: string[] = []
          if (item.external_file_id.startsWith(PENDING_PATH_LOOKUP_PREFIX)) {
            const targetKey = item.external_file_id.slice(PENDING_PATH_LOOKUP_PREFIX.length) || item.object_key
            const lastSlash = targetKey.lastIndexOf('/')
            const folder = lastSlash > 0 ? targetKey.slice(0, lastSlash) : '/'
            const name = lastSlash >= 0 ? targetKey.slice(lastSlash + 1) : targetKey
            let parsedList: unknown
            try {
              const listFetched = await fetchBoundedBytes(
                fetchFn,
                `https://api.imagekit.io/v1/files?path=${encodeURIComponent(folder)}&name=${encodeURIComponent(name)}`,
                {
                  method: 'GET',
                  headers: { Authorization: `Basic ${basicAuth}` },
                  redirect: 'error',
                },
                { timeoutMs: upstreamTimeoutMs, maxBytes: 512 * 1024 },
              )
              if (!listFetched.response.ok) {
                failedCount += 1
                await recordWorkerAttempt(item.id, item.claim_token, `ik_list_http_${listFetched.response.status}`)
                continue
              }
              parsedList = JSON.parse(new TextDecoder().decode(listFetched.bytes))
            } catch {
              failedCount += 1
              await recordWorkerAttempt(item.id, item.claim_token, 'ik_list_failed')
              continue
            }

            // Fail CLOSED on non-array / malformed list envelopes (never treat as absent!)
            if (!Array.isArray(parsedList)) {
              failedCount += 1
              await recordWorkerAttempt(item.id, item.claim_token, 'ik_list_malformed')
              continue
            }

            const typedList = parsedList as Array<{ fileId?: unknown; filePath?: unknown }>
            targetIds = typedList
              .filter(f => typeof f?.fileId === 'string' && IMAGEKIT_FILE_ID_RE.test(f.fileId) && f.filePath === targetKey)
              .map(f => String(f.fileId))

            // Do not resolve empty list immediately due to ImageKit search eventual consistency;
            // require aged + multi-attempt empty confirmation before concluding no file exists.
            if (targetIds.length === 0) {
              const createdMs = Date.parse(String(item.created_at ?? ''))
              const ageOk = Number.isFinite(createdMs) && (nowMs() - createdMs) >= emptyConfirmMinAgeMs
              if (item.attempts < emptyConfirmMinAttempts || !ageOk) {
                failedCount += 1
                await recordWorkerAttempt(item.id, item.claim_token, 'ik_list_empty_recheck')
                continue
              }
            }
          } else if (IMAGEKIT_FILE_ID_RE.test(item.external_file_id)) {
            targetIds = [item.external_file_id]
          } else {
            failedCount += 1
            await recordWorkerAttempt(item.id, item.claim_token, 'invalid_external_file_id')
            continue
          }

          let itemFailed = false
          for (const fid of targetIds) {
            try {
              const delRes = await fetchWithTimeout(
                fetchFn,
                `https://api.imagekit.io/v1/files/${encodeURIComponent(fid)}`,
                {
                  method: 'DELETE',
                  headers: { Authorization: `Basic ${basicAuth}` },
                  redirect: 'error',
                },
                upstreamTimeoutMs,
                64 * 1024,
              )
              await delRes.body?.cancel().catch(() => undefined)
              if (!delRes.ok && delRes.status !== 404) {
                itemFailed = true
                await recordWorkerAttempt(item.id, item.claim_token, `ik_delete_http_${delRes.status}`)
                break
              }
            } catch {
              itemFailed = true
              await recordWorkerAttempt(item.id, item.claim_token, 'ik_delete_network_or_timeout')
              break
            }
          }

          if (itemFailed) {
            failedCount += 1
          } else {
            const markRes = await callServiceRpc<unknown>(
              rawSupabaseUrl,
              serviceRoleKey,
              'admin_mark_orphan_cleanup_resolved',
              { p_queue_id: item.id, p_claim_token: item.claim_token },
            )
            if (markRes.ok && markRes.data === true) {
              resolvedCount += 1
            } else {
              failedCount += 1
            }
          }
        }

        return jsonResponse(failedCount === 0 ? 200 : 422, {
          ok: failedCount === 0,
          processed: claimedRes.data.length,
          resolvedCount,
          failedCount,
        }, env)
      }

      if (action !== 'backfill_verify') {
        return jsonResponse(400, { error: 'invalid_action' }, env)
      }

      // ---------------------------------------------------------------------
      // Worker 2: Atomic service-role verified backfill (`P7-01`, `P8-04`, `P8-05`)
      // ---------------------------------------------------------------------
      const rawLimit = Number(jsonRes.data.limit ?? 100)
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 100
      const runId = randomUuid().toLowerCase()

      const candidatesRes = await callServiceRpc<Array<{
        listing_id: string
        listing_owner_id: string
        listing_audience: string
        raw_url: string
        storage_provider: 'supabase' | 'imagekit' | null
        object_key: string | null
        parsed_owner_id: string | null
        canonical_url: string | null
        existing_asset_id: string | null
        conflict_detected: boolean
      }>>(
        rawSupabaseUrl,
        serviceRoleKey,
        'admin_list_unverified_marketplace_backfill_candidates',
        { p_limit: limit },
      )

      if (!candidatesRes.ok || !Array.isArray(candidatesRes.data)) {
        const status = candidatesRes.ok ? 502 : candidatesRes.status === 504 ? 504 : 502
        return jsonResponse(status, { error: 'backfill_candidate_query_failed' }, env)
      }

      const ikEndpointRaw = (env('IMAGEKIT_URL_ENDPOINT') ?? '').trim().replace(/\/+$/, '')
      const ikEndpoint = normalizeHttpEndpoint(ikEndpointRaw)
      const counts: Record<BackfillDisposition, number> = {
        verified_and_registered: 0,
        intentionally_skipped: 0,
        missing_object: 0,
        invalid_content: 0,
        ownership_mismatch: 0,
        provider_verification_failure: 0,
      }
      let auditWriteFailures = 0
      const items: Array<{
        listingId: string
        rawUrl: string
        disposition: BackfillDisposition
        reason: string
        assetId?: string
        auditRecorded: boolean
      }> = []

      const recordDisposition = async (params: {
        listingId: string
        ownerId: string | null
        provider: string | null
        objectKey: string | null
        rawUrl: string
        disposition: BackfillDisposition
        reason: string
        verifiedMime?: string | null
        verifiedBytes?: number | null
        assetId?: string
        skipAuditInsert?: boolean
      }) => {
        let auditRecorded = Boolean(params.skipAuditInsert)
        if (!params.skipAuditInsert) {
          const auditRes = await callServiceRpc<unknown>(
            rawSupabaseUrl,
            serviceRoleKey,
            'admin_record_marketplace_backfill_outcome',
            {
              p_run_id: runId,
              p_listing_id: params.listingId,
              p_owner_id: params.ownerId,
              p_provider: params.provider,
              p_object_key: params.objectKey,
              p_raw_url: params.rawUrl,
              p_disposition: params.disposition,
              p_reason: params.reason,
              p_verified_mime: params.verifiedMime ?? null,
              p_verified_bytes: params.verifiedBytes ?? null,
            },
          )
          auditRecorded = auditRes.ok && typeof auditRes.data === 'string'
          if (!auditRecorded) {
            auditWriteFailures += 1
          }
        }
        counts[params.disposition] += 1
        items.push({
          listingId: params.listingId,
          rawUrl: params.rawUrl,
          disposition: params.disposition,
          reason: params.reason,
          ...(params.assetId ? { assetId: params.assetId } : {}),
          auditRecorded,
        })
      }

      for (const c of candidatesRes.data) {
        if (!c.storage_provider || !c.object_key || !c.canonical_url || !c.parsed_owner_id) {
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: 'invalid_content',
            reason: 'untrusted_or_malformed_url',
          })
          continue
        }

        if (c.parsed_owner_id.toLowerCase() !== c.listing_owner_id.toLowerCase()) {
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: 'ownership_mismatch',
            reason: 'path_owner_mismatch',
          })
          continue
        }

        if (c.storage_provider === 'imagekit' && c.listing_audience !== 'global') {
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: 'intentionally_skipped',
            reason: 'imagekit_requires_global_audience',
          })
          continue
        }

        if (c.conflict_detected) {
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: 'intentionally_skipped',
            reason: 'non_marketplace_object_conflict',
          })
          continue
        }

        if (c.storage_provider === 'imagekit' && !ikEndpoint) {
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: 'provider_verification_failure',
            reason: 'imagekit_endpoint_unconfigured',
          })
          continue
        }

        let expectedEtag: string | null = null
        if (c.storage_provider === 'supabase') {
          const metaRes = await fetchStorageObjectMeta({
            supabaseUrl: rawSupabaseUrl,
            serviceRoleKey,
            objectKey: c.object_key,
          })
          if (!metaRes.ok) {
            await recordDisposition({
              listingId: c.listing_id,
              ownerId: c.listing_owner_id,
              provider: c.storage_provider,
              objectKey: c.object_key,
              rawUrl: c.raw_url,
              disposition: 'provider_verification_failure',
              reason: metaRes.detail,
            })
            continue
          }
          if (!metaRes.exists) {
            await recordDisposition({
              listingId: c.listing_id,
              ownerId: c.listing_owner_id,
              provider: c.storage_provider,
              objectKey: c.object_key,
              rawUrl: c.raw_url,
              disposition: 'missing_object',
              reason: 'http_404',
            })
            continue
          }
          if (!metaRes.etag) {
            await recordDisposition({
              listingId: c.listing_id,
              ownerId: c.listing_owner_id,
              provider: c.storage_provider,
              objectKey: c.object_key,
              rawUrl: c.raw_url,
              disposition: 'provider_verification_failure',
              reason: 'missing_storage_etag',
            })
            continue
          }
          expectedEtag = metaRes.etag
        }

        const fetchUrl = c.storage_provider === 'supabase'
          ? `${rawSupabaseUrl}/storage/v1/object/media/${c.object_key.split('/').map(encodeURIComponent).join('/')}`
          : c.canonical_url
        const fetchHeaders: Record<string, string> = c.storage_provider === 'supabase'
          ? { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` }
          : {}

        let fetchedBytes: Uint8Array
        let objRes: Response
        try {
          const fetched = await fetchBoundedBytes(
            fetchFn,
            fetchUrl,
            { method: 'GET', headers: fetchHeaders, redirect: 'error' },
            { timeoutMs: upstreamTimeoutMs, maxBytes: MARKETPLACE_MAX_IMAGE_BYTES },
          )
          objRes = fetched.response
          fetchedBytes = fetched.bytes
        } catch (err) {
          if (err instanceof UpstreamPayloadTooLargeError) {
            await recordDisposition({
              listingId: c.listing_id,
              ownerId: c.listing_owner_id,
              provider: c.storage_provider,
              objectKey: c.object_key,
              rawUrl: c.raw_url,
              disposition: 'invalid_content',
              reason: 'file_too_large',
            })
            continue
          }
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: 'provider_verification_failure',
            reason: err instanceof UpstreamTimeoutError ? 'stream_timeout' : 'storage_or_cdn_fetch_error',
          })
          continue
        }

        if (objRes.status === 404 || objRes.status === 400) {
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: 'missing_object',
            reason: `http_${objRes.status}`,
          })
          continue
        }
        if (!objRes.ok) {
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: 'provider_verification_failure',
            reason: `http_${objRes.status}`,
          })
          continue
        }

        const ext = c.object_key.split('.').pop() ?? ''
        const inspectOut = await inspectWithConcurrencyGuard(fetchedBytes, ext, {
          maxBytes: MARKETPLACE_MAX_IMAGE_BYTES,
          decodeRaster,
        })
        if (inspectOut.busy) {
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: 'provider_verification_failure',
            reason: 'decoder_busy',
          })
          continue
        }
        const check = inspectOut.result
        if (!check.ok) {
          const disp: BackfillDisposition = check.error === 'decoder_unavailable'
            ? 'provider_verification_failure'
            : 'invalid_content'
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: disp,
            reason: check.error,
          })
          continue
        }

        // Single atomic transaction: register + link + audit ('verified_and_registered') (P8-04)
        const atomicRes = await callServiceRpc<unknown>(
          rawSupabaseUrl,
          serviceRoleKey,
          'admin_register_and_link_backfill_asset',
          {
            p_run_id: runId,
            p_listing_id: c.listing_id,
            p_owner_id: c.listing_owner_id,
            p_provider: c.storage_provider,
            p_object_key: c.object_key,
            p_canonical_url: c.canonical_url,
            p_verified_mime: check.image.mime,
            p_verified_bytes: check.image.byteLength,
            p_expected_etag: expectedEtag,
          },
        )
        if (!atomicRes.ok || typeof atomicRes.data !== 'string' || !UUID_RE.test(atomicRes.data.trim())) {
          await recordDisposition({
            listingId: c.listing_id,
            ownerId: c.listing_owner_id,
            provider: c.storage_provider,
            objectKey: c.object_key,
            rawUrl: c.raw_url,
            disposition: 'provider_verification_failure',
            reason: 'atomic_register_link_failed',
          })
          continue
        }

        await recordDisposition({
          listingId: c.listing_id,
          ownerId: c.listing_owner_id,
          provider: c.storage_provider,
          objectKey: c.object_key,
          rawUrl: c.raw_url,
          disposition: 'verified_and_registered',
          reason: 'verified_raster_and_linked',
          verifiedMime: check.image.mime,
          verifiedBytes: check.image.byteLength,
          assetId: atomicRes.data.trim().toLowerCase(),
          skipAuditInsert: true,
        })
      }

      const failureCount =
        counts.missing_object +
        counts.invalid_content +
        counts.ownership_mismatch +
        counts.provider_verification_failure
      const cleanSuccess = failureCount === 0 && auditWriteFailures === 0

      // P8-05: Strict non-2xx (422) whenever failureCount > 0 or audit persistence failed;
      // clean batches (including skipped-only where zero failures occurred) return 200 ok: true.
      return jsonResponse(
        cleanSuccess ? 200 : 422,
        {
          ok: cleanSuccess,
          runId,
          totalScanned: candidatesRes.data.length,
          failureCount,
          auditWriteFailures,
          counts,
          items,
        },
        env,
      )
    }

    // -----------------------------------------------------------------------
    // User-authenticated Marketplace Media Endpoints
    // -----------------------------------------------------------------------
    const caller = await verifyAuth(req, env)
    if (!caller) {
      return jsonResponse(401, { error: 'unauthorized' }, env)
    }

    const maxPerMinute = parseEnvInt(env, 'MARKETPLACE_VERIFY_RATE_LIMIT_PER_MIN', 30, 5, 200)
    const rlState = await enforceDistributedRateLimit({
      supabaseUrl: rawSupabaseUrl,
      serviceRoleKey,
      userId: caller.id,
      clientIp: extractTrustedClientIp(req, env, requestMeta),
      maxPerMinute,
    })
    if (rlState === 'rate_limited') {
      return jsonResponse(429, { error: 'rate_limited' }, env, { 'Retry-After': '60' })
    }
    if (rlState === 'error') {
      return jsonResponse(503, { error: 'rate_limit_unavailable' }, env)
    }

    // -----------------------------------------------------------------------
    // Mode 1: Bounded Multipart ImageKit upload proxy (`global` only)
    // -----------------------------------------------------------------------
    if (reqContentType.includes('multipart/form-data')) {
      const ikEndpointRaw = (env('IMAGEKIT_URL_ENDPOINT') ?? '').trim().replace(/\/+$/, '')
      const ikPrivateKey = (env('IMAGEKIT_PRIVATE_KEY') ?? '').trim()
      const ikEndpoint = normalizeHttpEndpoint(ikEndpointRaw)
      if (
        !ikEndpoint ||
        ikEndpoint.protocol !== 'https:' ||
        ikEndpoint.hostname.toLowerCase() !== 'ik.imagekit.io' ||
        !ikPrivateKey
      ) {
        return jsonResponse(500, { error: 'imagekit_not_configured' }, env)
      }

      const multipartRes = await parseBoundedMultipart(req, {
        maxTotalBytes: DEFAULT_MAX_MULTIPART_BODY_BYTES,
        maxFileBytes: MARKETPLACE_MAX_IMAGE_BYTES,
        maxParts: DEFAULT_MAX_MULTIPART_PARTS,
        maxTextFieldBytes: DEFAULT_MAX_MULTIPART_TEXT_FIELD_BYTES,
        allowedFields: ['file', 'audience'],
        fileFields: ['file'],
        deadlineMs: requestDeadlineMs,
      })
      if (!multipartRes.ok) {
        return jsonResponse(multipartRes.status, { error: multipartRes.error }, env)
      }

      const rawAudience = (multipartRes.fields.audience ?? '').trim().toLowerCase()
      if (rawAudience !== 'global') {
        return jsonResponse(400, { error: 'imagekit_requires_global_audience' }, env)
      }

      const uploadedFile = multipartRes.files.file
      if (!uploadedFile) {
        return jsonResponse(400, { error: 'missing_file' }, env)
      }

      const inspectOut = await inspectWithConcurrencyGuard(uploadedFile.bytes, null, {
        maxBytes: MARKETPLACE_MAX_IMAGE_BYTES,
        decodeRaster,
      })
      if (inspectOut.busy) {
        return jsonResponse(503, { error: 'decoder_busy' }, env, { 'Retry-After': '2' })
      }
      const check = inspectOut.result
      if (!check.ok) {
        return jsonResponse(statusForValidationError(check.error), {
          error: check.error,
          detail: check.detail,
        }, env)
      }

      const folder = `/campus/public/marketplace/${caller.id}`
      const fileName = `marketplace-${randomUuid().toLowerCase()}.${check.image.ext}`
      const expectedObjectKey = `${folder}/${fileName}`
      const ikPrefix = `${ikEndpoint.origin}${ikEndpoint.pathname.replace(/\/+$/, '')}`
      const canonicalUrl = `${ikPrefix}${expectedObjectKey}`

      const uploadPayloadBytes = (
        check.image.canonicalBytes &&
        check.image.canonicalBytes.byteLength > 0 &&
        check.image.canonicalBytes.byteLength <= MARKETPLACE_MAX_IMAGE_BYTES
      )
        ? check.image.canonicalBytes
        : uploadedFile.bytes

      const upstreamForm = new FormData()
      // Share subarray bytes directly into FormData Blob without making an extra 5 MiB copy (`P8-11`)
      const verifiedBlob = new Blob([uploadPayloadBytes as Uint8Array<ArrayBuffer>], { type: check.image.mime })
      upstreamForm.append('file', verifiedBlob, fileName)
      upstreamForm.append('fileName', fileName)
      upstreamForm.append('folder', folder)
      upstreamForm.append('useUniqueFileName', 'false')
      upstreamForm.append('isPrivateFile', 'false')

      const basicAuth = btoa(`${ikPrivateKey}:`)
      let uploadRes: Response
      let uploadBytes: Uint8Array
      try {
        const fetched = await fetchBoundedBytes(
          fetchFn,
          'https://upload.imagekit.io/api/v1/files/upload',
          {
            method: 'POST',
            headers: { Authorization: `Basic ${basicAuth}` },
            body: upstreamForm,
            redirect: 'error',
          },
          { timeoutMs: upstreamTimeoutMs, maxBytes: DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES },
        )
        uploadRes = fetched.response
        uploadBytes = fetched.bytes
      } catch (err) {
        const reason = err instanceof UpstreamTimeoutError
          ? 'imagekit_upload_timeout'
          : err instanceof UpstreamPayloadTooLargeError
            ? 'imagekit_response_too_large'
            : 'imagekit_upload_network_error'
        const queued = await recordOrphanCleanup({
          supabaseUrl: rawSupabaseUrl,
          serviceRoleKey,
          ownerId: caller.id,
          externalFileId: `${PENDING_PATH_LOOKUP_PREFIX}${expectedObjectKey}`.slice(0, 256),
          objectKey: expectedObjectKey,
          reason,
        })
        const status = err instanceof UpstreamTimeoutError ? 504 : 502
        const errorCode = err instanceof UpstreamTimeoutError ? 'upstream_timeout' : 'imagekit_upload_failed'
        return jsonResponse(status, {
          error: errorCode,
          orphanQueued: queued,
          ...(!queued ? { cleanupAuditFailed: true } : {}),
        }, env)
      }

      if (!uploadRes.ok) {
        const queued = await recordOrphanCleanup({
          supabaseUrl: rawSupabaseUrl,
          serviceRoleKey,
          ownerId: caller.id,
          externalFileId: `${PENDING_PATH_LOOKUP_PREFIX}${expectedObjectKey}`.slice(0, 256),
          objectKey: expectedObjectKey,
          reason: `imagekit_upload_http_${uploadRes.status}`,
        })
        return jsonResponse(502, {
          error: 'imagekit_upload_failed',
          orphanQueued: queued,
          ...(!queued ? { cleanupAuditFailed: true } : {}),
        }, env)
      }

      let ikPayload: {
        fileId?: unknown
        filePath?: unknown
        size?: unknown
        fileType?: unknown
      } | null = null
      try {
        ikPayload = JSON.parse(new TextDecoder().decode(uploadBytes))
      } catch {
        ikPayload = null
      }

      const fileId = typeof ikPayload?.fileId === 'string' ? ikPayload.fileId.trim() : ''
      const filePath = typeof ikPayload?.filePath === 'string' ? ikPayload.filePath.trim() : ''
      const ikSize = ikPayload?.size
      const fileType = typeof ikPayload?.fileType === 'string' ? ikPayload.fileType.trim().toLowerCase() : ''

      // P7-05 / P8-07 / P9-02: Strict ImageKit field verification + guaranteed cleanup/enqueue on mismatch
      if (
        !ikPayload ||
        !IMAGEKIT_FILE_ID_RE.test(fileId) ||
        filePath !== expectedObjectKey ||
        !Number.isInteger(ikSize) ||
        ikSize !== uploadPayloadBytes.byteLength ||
        fileType !== 'image'
      ) {
        const cleanup = await attemptImageKitOrphanCleanup({
          supabaseUrl: rawSupabaseUrl,
          serviceRoleKey,
          ownerId: caller.id,
          externalFileId: fileId || null,
          objectKey: expectedObjectKey,
          basicAuth,
          reason: 'imagekit_verification_mismatch',
        })
        return jsonResponse(502, {
          error: 'imagekit_verification_mismatch',
          ...(!cleanup.cleaned && !cleanup.queued ? { cleanupAuditFailed: true } : {}),
        }, env)
      }

      const regRes = await registerVerifiedAsset({
        supabaseUrl: rawSupabaseUrl,
        serviceRoleKey,
        ownerId: caller.id,
        provider: 'imagekit',
        objectKey: expectedObjectKey,
        canonicalUrl,
        verifiedMime: check.image.mime,
        verifiedBytes: uploadPayloadBytes.byteLength,
        verificationMethod: 'edge_proxy_magic_bytes',
        externalFileId: fileId,
      })
      if (!regRes.ok) {
        const cleanup = await attemptImageKitOrphanCleanup({
          supabaseUrl: rawSupabaseUrl,
          serviceRoleKey,
          ownerId: caller.id,
          externalFileId: fileId,
          objectKey: expectedObjectKey,
          basicAuth,
          reason: 'registry_registration_failed',
        })
        return jsonResponse(502, {
          error: 'registry_registration_failed',
          ...(!cleanup.cleaned && !cleanup.queued ? { cleanupAuditFailed: true } : {}),
        }, env)
      }

      return jsonResponse(200, {
        ok: true,
        assetId: regRes.assetId,
        provider: 'imagekit',
        canonicalUrl,
        verifiedMime: check.image.mime,
        byteSize: uploadPayloadBytes.byteLength,
        width: check.image.width,
        height: check.image.height,
      }, env)
    }

    // -----------------------------------------------------------------------
    // Mode 2 & 3: Bounded JSON actions (`init_supabase_upload`, `verify_supabase`)
    // -----------------------------------------------------------------------
    const jsonRes = await parseBoundedJson(req, {
      maxBytes: DEFAULT_MAX_JSON_BODY_BYTES,
      deadlineMs: requestDeadlineMs,
    })
    if (!jsonRes.ok) {
      return jsonResponse(jsonRes.status, { error: jsonRes.error }, env)
    }
    const body = jsonRes.data
    const action = typeof body.action === 'string' ? body.action.trim() : ''

    if (action === 'backfill_verify' || action === 'process_orphan_cleanup') {
      return jsonResponse(403, { error: 'forbidden' }, env)
    }

    if (action === 'init_supabase_upload') {
      const rawExtOrMime = typeof body.ext === 'string'
        ? body.ext.trim().toLowerCase().replace(/^\./, '')
        : typeof body.contentType === 'string'
          ? body.contentType.trim().toLowerCase().split(';')[0]
          : 'jpg'
      const normalizedExt = EXT_ALIAS_MAP[rawExtOrMime]
      if (!normalizedExt) {
        return jsonResponse(400, { error: 'unsupported_image_type' }, env)
      }

      const intentRpc = await callServiceRpc<Array<{
        intent_id: string
        object_key: string
        canonical_url: string
        expires_at: string
      }>>(
        rawSupabaseUrl,
        serviceRoleKey,
        'admin_create_marketplace_upload_intent',
        { p_owner_id: caller.id, p_ext: normalizedExt },
      )

      if (!intentRpc.ok || !Array.isArray(intentRpc.data) || intentRpc.data.length === 0) {
        const status = !intentRpc.ok && intentRpc.status === 504 ? 504 : 502
        return jsonResponse(status, { error: 'intent_creation_failed' }, env)
      }
      const row = intentRpc.data[0]
      if (
        !UUID_RE.test(String(row.intent_id ?? '').trim()) ||
        !SUPABASE_MARKETPLACE_INTENT_KEY_RE.test(String(row.object_key ?? '')) ||
        typeof row.canonical_url !== 'string'
      ) {
        return jsonResponse(502, { error: 'intent_creation_failed' }, env)
      }

      return jsonResponse(200, {
        ok: true,
        intentId: row.intent_id.trim().toLowerCase(),
        objectKey: row.object_key,
        canonicalUrl: row.canonical_url,
        expiresAt: row.expires_at,
      }, env)
    }

    if (action !== 'verify_supabase') {
      return jsonResponse(400, { error: 'invalid_action' }, env)
    }

    const intentId = typeof body.intentId === 'string' ? body.intentId.trim().toLowerCase() : ''
    if (!UUID_RE.test(intentId)) {
      return jsonResponse(400, { error: 'missing_upload_intent' }, env)
    }

    const rawMediaUrl = typeof body.mediaUrl === 'string' ? body.mediaUrl.trim() : ''
    if (!rawMediaUrl || rawMediaUrl.length > 512 || hasUnsafeUrlChars(rawMediaUrl)) {
      return jsonResponse(400, { error: 'invalid_media_url' }, env)
    }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawMediaUrl)
    } catch {
      return jsonResponse(400, { error: 'invalid_media_url' }, env)
    }

    if (parsedUrl.origin.toLowerCase() !== supabaseOrigin) {
      return jsonResponse(400, { error: 'untrusted_origin' }, env)
    }

    const match = parsedUrl.pathname.match(SUPABASE_MEDIA_PATH_RE)
    if (!match) {
      return jsonResponse(400, { error: 'invalid_media_path' }, env)
    }
    const urlOwnerId = match[1].toLowerCase()
    const relativeName = match[2]
    const fileNameOnly = relativeName.split('/').pop() ?? ''
    if (!SAFE_IMAGE_FILENAME_RE.test(fileNameOnly) || relativeName.includes('..')) {
      return jsonResponse(400, { error: 'invalid_media_filename' }, env)
    }
    if (urlOwnerId !== caller.id) {
      return jsonResponse(403, { error: 'forbidden_owner' }, env)
    }

    const objectKey = `${urlOwnerId}/${relativeName}`
    if (!SUPABASE_MARKETPLACE_INTENT_KEY_RE.test(objectKey)) {
      return jsonResponse(400, { error: 'invalid_marketplace_object_path' }, env)
    }
    const canonicalUrl = `${supabaseOrigin}/storage/v1/object/public/media/${objectKey}`

    // Reject objects already bound to posts, clubs branding, or events covers (P7-02)
    const conflictRes = await callServiceRpc<unknown>(
      rawSupabaseUrl,
      serviceRoleKey,
      'admin_check_marketplace_object_conflicts',
      { p_object_key: objectKey },
    )
    if (!conflictRes.ok || typeof conflictRes.data !== 'boolean') {
      return jsonResponse(!conflictRes.ok && conflictRes.status === 504 ? 504 : 502, {
        error: 'gate_check_failed',
      }, env)
    }
    if (conflictRes.data) {
      return jsonResponse(409, { error: 'post_media_conflict' }, env)
    }

    // P8-10 / P9-05: Acquire per-claim token lease (90s) BEFORE downloading/decoding
    const claimRes = await callServiceRpc<unknown>(
      rawSupabaseUrl,
      serviceRoleKey,
      'admin_claim_marketplace_upload_intent',
      { p_intent_id: intentId, p_owner_id: caller.id, p_object_key: objectKey, p_lease_seconds: 90 },
    )
    if (!claimRes.ok) {
      return jsonResponse(claimRes.status === 504 ? 504 : 502, { error: 'intent_claim_failed' }, env)
    }
    const claimToken = typeof claimRes.data === 'string' && UUID_RE.test(claimRes.data.trim())
      ? claimRes.data.trim().toLowerCase()
      : null
    if (!claimToken) {
      return jsonResponse(409, { error: 'upload_intent_invalid' }, env)
    }

    const releaseIntent = async (markConsumed: boolean): Promise<boolean> => {
      const relRes = await callServiceRpc<unknown>(
        rawSupabaseUrl,
        serviceRoleKey,
        'admin_release_marketplace_upload_intent',
        { p_intent_id: intentId, p_claim_token: claimToken, p_mark_consumed: markConsumed },
      )
      return relRes.ok && relRes.data === true
    }

    // P8-02: Capture live Storage eTag + size BEFORE downloading bytes so any
    // concurrent same-size overwrite fails registration (eliminating TOCTOU)
    const metaRes = await fetchStorageObjectMeta({
      supabaseUrl: rawSupabaseUrl,
      serviceRoleKey,
      objectKey,
    })
    if (!metaRes.ok) {
      await releaseIntent(false)
      return jsonResponse(metaRes.status, { error: 'storage_meta_check_failed' }, env)
    }
    if (!metaRes.exists) {
      await releaseIntent(false)
      return jsonResponse(404, { error: 'object_not_found' }, env)
    }
    if (!metaRes.etag) {
      await releaseIntent(false)
      return jsonResponse(502, { error: 'storage_missing_etag' }, env)
    }
    const expectedEtag = metaRes.etag

    // Download actual stored bytes from private Storage bucket using full deadline + size cap
    let objRes: Response
    let storedBytes: Uint8Array
    try {
      const fetched = await fetchBoundedBytes(
        fetchFn,
        `${rawSupabaseUrl}/storage/v1/object/media/${objectKey.split('/').map(encodeURIComponent).join('/')}`,
        {
          method: 'GET',
          headers: {
            apikey: serviceRoleKey,
            Authorization: `Bearer ${serviceRoleKey}`,
          },
          redirect: 'error',
        },
        { timeoutMs: upstreamTimeoutMs, maxBytes: MARKETPLACE_MAX_IMAGE_BYTES },
      )
      objRes = fetched.response
      storedBytes = fetched.bytes
    } catch (err) {
      await releaseIntent(false)
      if (err instanceof UpstreamPayloadTooLargeError) {
        return jsonResponse(413, { error: 'file_too_large', maxBytes: MARKETPLACE_MAX_IMAGE_BYTES }, env)
      }
      if (err instanceof UpstreamTimeoutError) {
        return jsonResponse(504, { error: 'upstream_timeout' }, env)
      }
      return jsonResponse(502, { error: 'storage_fetch_failed' }, env)
    }

    if (objRes.status === 404 || objRes.status === 400) {
      await releaseIntent(false)
      return jsonResponse(404, { error: 'object_not_found' }, env)
    }
    if (!objRes.ok) {
      await releaseIntent(false)
      return jsonResponse(502, { error: 'storage_fetch_failed' }, env)
    }

    const ext = fileNameOnly.split('.').pop() ?? ''
    const inspectOut = await inspectWithConcurrencyGuard(storedBytes, ext, {
      maxBytes: MARKETPLACE_MAX_IMAGE_BYTES,
      decodeRaster,
    })
    if (inspectOut.busy) {
      await releaseIntent(false)
      return jsonResponse(503, { error: 'decoder_busy' }, env, { 'Retry-After': '2' })
    }
    const check = inspectOut.result
    if (!check.ok) {
      await releaseIntent(check.error !== 'decoder_unavailable')
      return jsonResponse(statusForValidationError(check.error), {
        error: check.error,
        detail: check.detail,
      }, env)
    }

    let finalVerifiedBytes = check.image.byteLength
    let finalExpectedEtag = expectedEtag
    if (
      check.image.hasUntrustedMetadata &&
      check.image.canonicalBytes &&
      check.image.canonicalBytes.byteLength > 0 &&
      check.image.canonicalBytes.byteLength <= MARKETPLACE_MAX_IMAGE_BYTES
    ) {
      // Strip untrusted metadata/comments (e.g., pre-SOS JPEG COM/APPn, PNG tEXt, GIF 0x21 0xFE)
      // inside private Storage while the intent lock is held (`F10-01`).
      let overwriteRes: Response
      try {
        overwriteRes = await fetchWithTimeout(
          fetchFn,
          `${rawSupabaseUrl}/storage/v1/object/media/${objectKey.split('/').map(encodeURIComponent).join('/')}`,
          {
            method: 'PUT',
            headers: {
              apikey: serviceRoleKey,
              Authorization: `Bearer ${serviceRoleKey}`,
              'Content-Type': check.image.mime,
              'x-upsert': 'true',
            },
            body: check.image.canonicalBytes as Uint8Array<ArrayBuffer>,
            redirect: 'error',
          },
          upstreamTimeoutMs,
          64 * 1024,
        )
        await overwriteRes.body?.cancel().catch(() => undefined)
      } catch (err) {
        await releaseIntent(false)
        if (err instanceof UpstreamTimeoutError) {
          return jsonResponse(504, { error: 'upstream_timeout' }, env)
        }
        return jsonResponse(502, { error: 'storage_sanitize_failed' }, env)
      }
      if (!overwriteRes.ok) {
        await releaseIntent(false)
        return jsonResponse(502, { error: 'storage_sanitize_failed' }, env)
      }
      const postMeta = await fetchStorageObjectMeta({
        supabaseUrl: rawSupabaseUrl,
        serviceRoleKey,
        objectKey,
      })
      if (!postMeta.ok || !postMeta.exists || !postMeta.etag) {
        await releaseIntent(false)
        return jsonResponse(!postMeta.ok ? postMeta.status : 502, { error: 'storage_meta_check_failed' }, env)
      }
      finalVerifiedBytes = check.image.canonicalBytes.byteLength
      finalExpectedEtag = postMeta.etag
    }

    const regRes = await registerVerifiedAsset({
      supabaseUrl: rawSupabaseUrl,
      serviceRoleKey,
      ownerId: caller.id,
      provider: 'supabase',
      objectKey,
      canonicalUrl,
      verifiedMime: check.image.mime,
      verifiedBytes: finalVerifiedBytes,
      verificationMethod: 'edge_storage_inspect',
      externalFileId: null,
      storageIntentId: intentId,
      expectedEtag: finalExpectedEtag,
      claimToken,
    })
    if (!regRes.ok) {
      const msgLower = regRes.detail.toLowerCase()
      const released = await releaseIntent(false)
      if (msgLower.includes('etag') && msgLower.includes('changed')) {
        return jsonResponse(409, { error: 'storage_object_mutated' }, env)
      }
      if (msgLower.includes('intent') || msgLower.includes('reused') || msgLower.includes('superseded')) {
        return jsonResponse(409, { error: 'upload_intent_invalid', claimReleased: released }, env)
      }
      return jsonResponse(502, { error: 'registry_registration_failed', claimReleased: released }, env)
    }

    return jsonResponse(200, {
      ok: true,
      assetId: regRes.assetId,
      provider: 'supabase',
      canonicalUrl,
      verifiedMime: check.image.mime,
      byteSize: finalVerifiedBytes,
      width: check.image.width,
      height: check.image.height,
    }, env)
  }
}
