/**
 * Signed-URL media presentation layer (migrations 0051 + 0080 + 0081).
 *
 * Resolves presentation URLs across all three CAMPUS storage backends:
 *   1. Legacy private Supabase `media` bucket (`/storage/v1/object/public/media/`),
 *      minted via `supabase.storage.from('media').createSignedUrl(...)` and
 *      warmed in `mediaCache`.
 *   2. College-restricted ImageKit assets (`/campus/restricted/(posts|thumbs)/<uid>/...`),
 *      authorized & signed short-lived via Edge Function `get-media-url` (authenticated only).
 *   3. Single private Backblaze B2 bucket videos (`/posts/(public|college)/<uid>/...`),
 *      ALWAYS authorized against database visibility & signed short-lived via
 *      `get-media-url` (supports authenticated members AND verified anon callers for
 *      genuinely public posts).
 *
 * Security invariants:
 *   - Public ImageKit images (`/campus/public/...`) and avatars pass through directly.
 *   - Temporary signed B2 / restricted ImageKit URLs live ONLY in per-session memory
 *     (`store`, purged by `clearSignedMediaSession()`), NEVER written to `CacheStorage`.
 *   - Expired or errored playback URLs re-authorize cleanly via `refreshSignedMedia()`.
 */
import { useCallback, useEffect, useState } from 'react'
import { canonicalMediaKey } from './mediaAspect'
import { supabase, supabaseUrl, supabaseAnonKey } from './supabase'
import { cachedMediaUrl, warmMedia } from './mediaCache'

const MEDIA_SEGMENT = '/storage/v1/object/public/media/'
const IK_RESTRICTED_URL_RE = /\/campus\/restricted\/(?:posts|thumbs|chat)\/[0-9a-f-]{36}\//i
const B2_PRIVATE_BUCKET_URL_RE = /\/(?:posts\/(?:college|public)|chat)\/[0-9a-f-]{36}\//i

const MEDIA_TTL_S = 6 * 60 * 60            // legacy Supabase media mint for 6 h
const EXTERNAL_FALLBACK_TTL_S = 900        // fallback TTL matching Phase 2/3 default (15 min)
const TTL_MARGIN_MS = 60 * 1000            // treat as stale 1 min before expiry
const FAIL_COOLDOWN_MS = 60 * 1000         // backoff on failed signing to prevent HTTP 400 retry storms
const BATCH_WINDOW_MS = 8                  // coalesce burst signing requests into 1 Edge call
const MAX_BATCH_SIZE = 10

type Entry = { url: string | null; rawUrl?: string | null; exp: number; failedUntil?: number; pending?: Promise<void> }
type SignedResult = { url: string; expiresIn?: number }

type NativeVideoCacheBridge = {
  register?: (signedUrl: string, canonicalKey: string) => string
  prewarm?: (signedUrl: string, canonicalKey: string, maxBytes: number) => void
  clear?: () => void
}

function getNativeVideoCacheBridge(): NativeVideoCacheBridge | null {
  if (typeof window === 'undefined') return null
  return (window as Window & { CampusVideoCache?: NativeVideoCacheBridge }).CampusVideoCache ?? null
}

function maybeProxyNativeVideoUrl(source: string, signedUrl: string): string {
  if (!isPrivateB2VideoUrl(source) || source.includes('/chat/')) return signedUrl
  const bridge = getNativeVideoCacheBridge()
  if (!bridge?.register) return signedUrl
  try {
    const key = canonicalMediaKey(source) || source
    const proxied = bridge.register(signedUrl, key)
    return proxied && proxied.startsWith('https://') ? proxied : signedUrl
  } catch {
    return signedUrl
  }
}

function imageKitTransformForSource(source: string): Record<string, unknown> | undefined {
  if (!isRestrictedImageKitUrl(source) || source.includes('/chat/')) return undefined
  if (source.includes('/thumbs/')) {
    return { width: 720, quality: 78, format: 'auto' }
  }
  return { width: 1080, quality: 80, format: 'auto' }
}

const store = new Map<string, Entry>()
const listeners = new Set<() => void>()
const preconnectedOrigins = new Set<string>()

const batchOptIn = (() => {
  try {
    return (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_MEDIA_BATCH_SIGNING === 'true'
  } catch {
    return false
  }
})()

let cachedBearerToken: string | null = null
let authListenerBound = false
let inFlightSessionToken: Promise<string> | null = null
let batchSupported: boolean | null = batchOptIn ? null : false

export type ExternalMediaSignOptions = {
  postId?: string
  chatMessageId?: string
  ttlSeconds?: number
}

export type ExternalMediaSigner = (
  source: string,
  postIdOrOptions?: string | ExternalMediaSignOptions,
) => Promise<SignedResult | null>

function notify(): void {
  for (const l of [...listeners]) l()
}

function preconnectOrigin(rawUrl: string): void {
  if (typeof document === 'undefined' || !document.head || preconnectedOrigins.size >= 12) return
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return
    const origin = parsed.origin
    if (preconnectedOrigins.has(origin)) return
    preconnectedOrigins.add(origin)

    const dns = document.createElement('link')
    dns.rel = 'dns-prefetch'
    dns.href = origin
    document.head.appendChild(dns)

    const pre = document.createElement('link')
    pre.rel = 'preconnect'
    pre.href = origin
    pre.crossOrigin = 'anonymous'
    document.head.appendChild(pre)
  } catch { /* ignore invalid URLs */ }
}

function ensureAuthTokenListener(): void {
  if (authListenerBound || !supabase) return
  authListenerBound = true
  try {
    supabase.auth.onAuthStateChange((_event, session) => {
      cachedBearerToken = session?.access_token ?? null
    })
  } catch { /* test stubs may omit onAuthStateChange */ }
}

async function getBearerToken(): Promise<string> {
  ensureAuthTokenListener()
  if (supabaseUrl) preconnectOrigin(supabaseUrl)
  if (cachedBearerToken) return cachedBearerToken
  if (!supabase) return supabaseAnonKey
  if (!inFlightSessionToken) {
    inFlightSessionToken = (async () => {
      try {
        const { data: sessionData } = await supabase.auth.getSession()
        const tok = sessionData?.session?.access_token
        if (tok) {
          cachedBearerToken = tok
          return tok
        }
      } catch { /* fall back cleanly to anon key */ }
      return supabaseAnonKey
    })().finally(() => {
      inFlightSessionToken = null
    })
  }
  return inFlightSessionToken
}

export function isSupabaseMediaBucketUrl(url: string): boolean {
  return url.includes(MEDIA_SEGMENT)
}

/** Restricted ImageKit files ONLY (public `/campus/public/...` passes straight through). */
export function isRestrictedImageKitUrl(url: string): boolean {
  return IK_RESTRICTED_URL_RE.test(url)
}

/** Single private Backblaze B2 bucket URLs for BOTH `public` and `college` videos. */
export function isPrivateB2VideoUrl(url: string): boolean {
  return B2_PRIVATE_BUCKET_URL_RE.test(url)
}

/** Backwards-compatible union check: true when external Edge-Function signing is needed. */
export function isRestrictedExternalMediaUrl(url: string): boolean {
  return isRestrictedImageKitUrl(url) || isPrivateB2VideoUrl(url)
}

/** True when `url` requires an authorized signed URL before rendering. */
export function requiresSignedMedia(url: string): boolean {
  return isSupabaseMediaBucketUrl(url) || isRestrictedExternalMediaUrl(url)
}

function objectPathOf(url: string): string | null {
  const i = url.indexOf(MEDIA_SEGMENT)
  return i < 0 ? null : url.slice(i + MEDIA_SEGMENT.length).split('?')[0]
}

function storageBaseUrl(): string {
  return `${supabaseUrl.replace(/\/+$/, '')}/storage/v1`
}

let activeExternalSigner: ExternalMediaSigner = defaultSignExternalMedia
let activeClock: () => number = () => Date.now()
let sessionEpoch = 0
let batchProbePromise: Promise<void> | null = null

type PendingBatchItem = {
  source: string
  postId?: string
  resolve: (result: SignedResult | null) => void
}

let externalBatchQueue: PendingBatchItem[] = []
let externalBatchTimer: ReturnType<typeof setTimeout> | null = null

async function defaultSignExternalMedia(
  source: string,
  postIdOrOptions?: string | ExternalMediaSignOptions,
): Promise<SignedResult | null> {
  if (!supabaseUrl || !supabaseAnonKey) return null

  const opts: ExternalMediaSignOptions = typeof postIdOrOptions === 'string'
    ? { postId: postIdOrOptions }
    : (postIdOrOptions ?? {})

  // Signed-in members present their Supabase JWT; signed-out visitors present
  // `supabaseAnonKey` so genuinely public B2 posts still play while college-only,
  // restricted ImageKit, and all chat assets fail closed with 404.
  const bearerToken = await getBearerToken()
  preconnectOrigin(source)

  const endpoint = `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/get-media-url`
  const body: Record<string, unknown> = { mediaUrl: source }
  if (opts.postId) body.postId = opts.postId
  if (opts.chatMessageId) body.chatMessageId = opts.chatMessageId
  if (opts.ttlSeconds) body.ttlSeconds = opts.ttlSeconds
  const ikTransform = imageKitTransformForSource(source)
  if (ikTransform) body.transform = ikTransform

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearerToken}`,
      apikey: supabaseAnonKey,
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) return null
  const payload = (await res.json().catch(() => null)) as { ok?: boolean; url?: string; expiresIn?: number } | null
  if (!payload?.ok || typeof payload.url !== 'string' || !payload.url) return null
  preconnectOrigin(payload.url)
  return {
    url: payload.url,
    expiresIn: typeof payload.expiresIn === 'number' ? payload.expiresIn : EXTERNAL_FALLBACK_TTL_S,
  }
}

async function flushExternalBatchChunk(chunk: PendingBatchItem[]): Promise<void> {
  if (chunk.length === 0) return
  if (batchSupported === null && batchProbePromise) {
    await batchProbePromise.catch(() => undefined)
  }
  if (
    chunk.length === 1
    || activeExternalSigner !== defaultSignExternalMedia
    || batchSupported === false
    || !supabaseUrl
    || !supabaseAnonKey
  ) {
    await Promise.all(chunk.map(async item => {
      try {
        const res = await activeExternalSigner(item.source, item.postId)
        item.resolve(res)
      } catch {
        item.resolve(null)
      }
    }))
    return
  }

  let releaseProbe: (() => void) | null = null
  if (batchSupported === null) {
    batchProbePromise = new Promise(resolve => { releaseProbe = resolve })
  }

  try {
    const bearerToken = await getBearerToken()
    for (const item of chunk) preconnectOrigin(item.source)

    const endpoint = `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/get-media-url`
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bearerToken}`,
        apikey: supabaseAnonKey,
      },
      body: JSON.stringify({
        items: chunk.map(item => {
          const payloadItem: Record<string, unknown> = { mediaUrl: item.source }
          if (item.postId) payloadItem.postId = item.postId
          const ikTransform = imageKitTransformForSource(item.source)
          if (ikTransform) payloadItem.transform = ikTransform
          return payloadItem
        }),
      }),
    })

    if (res.status === 400) {
      // Backwards-compatible fallback if deployed edge function has not been updated to batch yet.
      batchSupported = false
      await Promise.all(chunk.map(async item => {
        try {
          const single = await defaultSignExternalMedia(item.source, item.postId)
          item.resolve(single)
        } catch {
          item.resolve(null)
        }
      }))
      return
    }

    if (!res.ok) {
      for (const item of chunk) item.resolve(null)
      return
    }

    const payload = (await res.json().catch(() => null)) as {
      ok?: boolean
      results?: Array<{ mediaUrl?: string; ok?: boolean; url?: string; expiresIn?: number }>
    } | null

    if (!payload?.ok || !Array.isArray(payload.results)) {
      batchSupported = false
      await Promise.all(chunk.map(async item => {
        try {
          const single = await defaultSignExternalMedia(item.source, item.postId)
          item.resolve(single)
        } catch {
          item.resolve(null)
        }
      }))
      return
    }

    batchSupported = true
    chunk.forEach((item, idx) => {
      const match = payload.results?.[idx]
      if (match?.ok && typeof match.url === 'string' && match.url) {
        preconnectOrigin(match.url)
        item.resolve({
          url: match.url,
          expiresIn: typeof match.expiresIn === 'number' ? match.expiresIn : EXTERNAL_FALLBACK_TTL_S,
        })
      } else {
        item.resolve(null)
      }
    })
  } catch {
    for (const item of chunk) item.resolve(null)
  } finally {
    if (releaseProbe) {
      batchProbePromise = null
      releaseProbe()
    }
  }
}

function flushExternalBatchQueue(): void {
  externalBatchTimer = null
  if (externalBatchQueue.length === 0) return
  const all = externalBatchQueue
  externalBatchQueue = []
  for (let i = 0; i < all.length; i += MAX_BATCH_SIZE) {
    void flushExternalBatchChunk(all.slice(i, i + MAX_BATCH_SIZE))
  }
}

function signExternalBatched(source: string, postId?: string): Promise<SignedResult | null> {
  if (activeExternalSigner !== defaultSignExternalMedia || batchSupported === false) {
    return activeExternalSigner(source, postId)
  }
  return new Promise(resolve => {
    externalBatchQueue.push({ source, postId, resolve })
    if (externalBatchQueue.length >= MAX_BATCH_SIZE) {
      if (externalBatchTimer) {
        clearTimeout(externalBatchTimer)
        externalBatchTimer = null
      }
      flushExternalBatchQueue()
      return
    }
    if (!externalBatchTimer) {
      externalBatchTimer = setTimeout(flushExternalBatchQueue, BATCH_WINDOW_MS)
    }
  })
}

/** Override external media signer (used by local mocked integration tests). */
export function setExternalMediaSignerForTest(signer?: ExternalMediaSigner): void {
  activeExternalSigner = signer ?? defaultSignExternalMedia
  batchSupported = batchOptIn ? null : false
  batchProbePromise = null
}

/** Override internal clock (used by local unit tests for cooldown/expiry). */
export function setSignedMediaClockForTest(clock?: () => number): void {
  activeClock = clock ?? (() => Date.now())
}

/** Sign one private ImageKit or Backblaze B2 media URL directly (used for ephemeral chat/view-once delivery). */
export function signExternalMediaUrl(
  source: string,
  options?: ExternalMediaSignOptions,
): Promise<SignedResult | null> {
  return activeExternalSigner(source, options)
}

/** Resolve one source: mint a signed URL (or cache pass-through). */
export function enqueueSignedMedia(source: string, postId?: string): Promise<void> {
  const hit = store.get(source)
  if (hit) {
    if (hit.url && hit.exp > activeClock()) return Promise.resolve()
    if (hit.pending) return hit.pending
    if (!hit.url && hit.failedUntil && hit.failedUntil > activeClock()) return Promise.resolve()
  }

  const isLegacy = isSupabaseMediaBucketUrl(source)
  const isExternalSigned = !isLegacy && isRestrictedExternalMediaUrl(source)

  if (!isLegacy && !isExternalSigned) {
    preconnectOrigin(source)
    store.set(source, { url: source, exp: Number.MAX_SAFE_INTEGER })
    notify()
    return Promise.resolve()
  }

  const myEpoch = sessionEpoch
  const pending = (async () => {
    try {
      if (isExternalSigned) {
        const signed = await signExternalBatched(source, postId)
        if (sessionEpoch !== myEpoch) return
        if (!signed?.url) {
          store.set(source, { url: null, exp: 0, failedUntil: activeClock() + FAIL_COOLDOWN_MS })
          return
        }
        const ttlMs = Math.max(10_000, (signed.expiresIn ?? EXTERNAL_FALLBACK_TTL_S) * 1000 - TTL_MARGIN_MS)
        // Temporary B2 & restricted ImageKit URLs NEVER enter persistent CacheStorage.
        // On Android APK, authorized post/reel B2 videos stream through native Media3 SimpleCache
        // keyed by canonical storage path so URL rotation reuses cached video chunks cleanly.
        const deliveryUrl = maybeProxyNativeVideoUrl(source, signed.url)
        store.set(source, { url: deliveryUrl, rawUrl: signed.url, exp: activeClock() + ttlMs })
        return
      }

      const path = objectPathOf(source)
      if (!path || !supabase) {
        if (sessionEpoch === myEpoch) store.set(source, { url: null, exp: 0, failedUntil: activeClock() + FAIL_COOLDOWN_MS })
        return
      }
      const { data, error } = await supabase.storage.from('media').createSignedUrl(path, MEDIA_TTL_S)
      if (sessionEpoch !== myEpoch) return
      const raw = error || !data?.signedUrl ? null : data.signedUrl
      const real = raw ? (raw.startsWith('/') ? `${storageBaseUrl()}${raw}` : raw) : null
      if (!real) {
        store.set(source, { url: null, exp: 0, failedUntil: activeClock() + FAIL_COOLDOWN_MS })
        return
      }
      preconnectOrigin(real)
      const cached = await cachedMediaUrl(path)
      if (sessionEpoch !== myEpoch) return
      if (cached) {
        store.set(source, { url: cached, exp: Number.MAX_SAFE_INTEGER })
      } else {
        store.set(source, { url: real, exp: activeClock() + MEDIA_TTL_S * 1000 - TTL_MARGIN_MS })
        void warmMedia(path, real)
      }
    } catch {
      if (sessionEpoch === myEpoch) store.set(source, { url: null, exp: 0, failedUntil: activeClock() + FAIL_COOLDOWN_MS })
    } finally {
      if (sessionEpoch === myEpoch) {
        const e = store.get(source) ?? { url: null, exp: 0 }
        store.set(source, { url: e.url, rawUrl: e.rawUrl, exp: e.exp, failedUntil: e.failedUntil, pending: undefined })
        notify()
      }
    }
  })()

  store.set(source, { url: null, exp: 0, pending })
  return pending
}

/**
 * Invalidate an expired/errored cached signed URL for `source` and re-authorize
 * via `get-media-url` (or Supabase Storage) against live DB visibility.
 */
export async function refreshSignedMedia(source: string, postId?: string): Promise<string | null> {
  if (!source) return null
  if (!requiresSignedMedia(source)) return source
  store.delete(source)
  notify()
  await enqueueSignedMedia(source, postId)
  const next = store.get(source)
  return next?.url && next.exp > activeClock() ? next.url : null
}

export type SignedMedia = {
  urls: string[]
  ready: boolean
  /** At least one source failed authorization or could not be signed */
  blocked: boolean
  /** Force a fresh server authorization check for expired playback URLs */
  refresh: (source?: string) => Promise<void>
}

/**
 * Resolve one or more URLs imperatively (useful outside React hooks & in tests).
 */
export async function resolveSignedMediaList(
  urls: string[] | null | undefined,
  postId?: string,
): Promise<SignedMedia> {
  const list = urls?.filter(Boolean) ?? []
  const refresh = async (source?: string): Promise<void> => {
    const targets = source ? [source] : list
    await Promise.all(targets.filter(requiresSignedMedia).map(u => refreshSignedMedia(u, postId)))
  }
  if (!list.length) return { urls: [], ready: true, blocked: false, refresh }
  await Promise.all(list.filter(requiresSignedMedia).map(u => enqueueSignedMedia(u, postId)))
  const missing = list.some(u => requiresSignedMedia(u) && !store.get(u)?.url)
  const blocked = list.some(u => {
    const e = store.get(u)
    return requiresSignedMedia(u) && e !== undefined && (!e.url || e.exp <= activeClock()) && !e.pending
  })
  return {
    urls: list.map(u => {
      if (!requiresSignedMedia(u)) return u
      const e = store.get(u)
      return e?.url && e.exp > activeClock() ? e.url : ''
    }),
    ready: !missing || blocked,
    blocked,
    refresh,
  }
}

/**
 * Single-source variant for covers, logos, thumbnails, and listing photos.
 */
export function useSignedMediaUrl(
  source: string | null | undefined,
  postId?: string,
): { url: string | null; ready: boolean; blocked: boolean; refresh: () => Promise<void> } {
  const resolved = useSignedMedia(source ? [source] : [], postId)
  const out = resolved.urls[0]
  return {
    url: out || null,
    ready: resolved.ready,
    blocked: resolved.blocked,
    refresh: () => resolved.refresh(source ?? undefined),
  }
}

/**
 * React hook: return feed-shaped media, presentation-resolved. Public ImageKit
 * URLs pass through untouched; Supabase `media` bucket, restricted ImageKit,
 * and ALL single-private-bucket B2 video assets resolve asynchronously via signed URLs.
 */
export function useSignedMedia(urls: string[] | null | undefined, postId?: string): SignedMedia {
  const list = urls?.filter(Boolean) ?? []
  const needsSigning = list.some(requiresSignedMedia)
  const key = needsSigning ? `${postId ?? ''}:${list.join('|')}` : ''
  const [, bump] = useState(0)

  useEffect(() => {
    if (!needsSigning) return
    const rerender = (): void => { bump(v => v + 1) }
    listeners.add(rerender)
    for (const u of list) {
      if (requiresSignedMedia(u)) void enqueueSignedMedia(u, postId)
    }
    return () => { listeners.delete(rerender) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-kick when source list/postId changes
  }, [needsSigning, key])

  const refresh = useCallback(async (source?: string): Promise<void> => {
    const targets = source ? [source] : list
    await Promise.all(targets.filter(requiresSignedMedia).map(u => refreshSignedMedia(u, postId)))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed cleanly by key
  }, [key, postId])

  if (!list.length) return { urls: list, ready: true, blocked: false, refresh }
  const missing = list.some(u => {
    if (!requiresSignedMedia(u)) return false
    const e = store.get(u)
    return !e || e.pending !== undefined
  })
  const blocked = list.some(u => {
    const e = store.get(u)
    return requiresSignedMedia(u) && e !== undefined && (!e.url || e.exp <= activeClock()) && !e.pending
  })
  return {
    urls: list.map(u => {
      if (!requiresSignedMedia(u)) return u
      const e = store.get(u)
      return e?.url && e.exp > activeClock() ? e.url : ''
    }),
    ready: !missing,
    blocked,
    refresh,
  }
}

export function peekSignedMediaUrl(source: string | null | undefined): string | null {
  if (!source) return null
  if (!requiresSignedMedia(source)) return source
  const hit = store.get(source)
  return hit?.url && hit.exp > activeClock() ? hit.url : null
}

/**
 * Returns the resolved direct upstream CDN/B2 signed URL (before local Android
 * stream proxy wrapping), used by native Media3 prewarmers.
 */
export function peekUpstreamSignedMediaUrl(source: string | null | undefined): string | null {
  if (!source) return null
  if (!requiresSignedMedia(source)) return source
  const hit = store.get(source)
  if (!hit || hit.exp <= activeClock()) return null
  return hit.rawUrl || hit.url || null
}

export function clearSignedMediaSession(): void {
  sessionEpoch += 1
  cachedBearerToken = null
  inFlightSessionToken = null
  if (externalBatchTimer) {
    clearTimeout(externalBatchTimer)
    externalBatchTimer = null
  }
  const stale = externalBatchQueue
  externalBatchQueue = []
  for (const item of stale) item.resolve(null)
  store.clear()
  try {
    getNativeVideoCacheBridge()?.clear?.()
  } catch { /* ignore native bridge errors */ }
  notify()
}

/**
 * Warm signed media before it scrolls into view (next feed page, reels strip).
 */
export function prefetchSignedMedia(sources: string[] | null | undefined, limit = 6, postId?: string): void {
  const list = sources?.filter(Boolean) ?? []
  let queued = 0
  for (const source of list) {
    if (queued >= limit) break
    if (!requiresSignedMedia(source)) continue
    const hit = store.get(source)
    if (hit && ((hit.url && hit.exp > activeClock()) || hit.pending || (!hit.url && hit.failedUntil && hit.failedUntil > activeClock()))) continue
    void enqueueSignedMedia(source, postId)
    queued += 1
  }
}
