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
import { supabase, supabaseUrl, supabaseAnonKey } from './supabase'
import { cachedMediaUrl, warmMedia } from './mediaCache'

const MEDIA_SEGMENT = '/storage/v1/object/public/media/'
const IK_RESTRICTED_URL_RE = /\/campus\/restricted\/(?:posts|thumbs|chat)\/[0-9a-f-]{36}\//i
const B2_PRIVATE_BUCKET_URL_RE = /\/(?:posts\/(?:college|public)|chat)\/[0-9a-f-]{36}\//i

const MEDIA_TTL_S = 6 * 60 * 60            // legacy Supabase media mint for 6 h
const EXTERNAL_FALLBACK_TTL_S = 900        // fallback TTL matching Phase 2/3 default (15 min)
const TTL_MARGIN_MS = 60 * 1000            // treat as stale 1 min before expiry

type Entry = { url: string | null; exp: number; pending?: Promise<void> }

const store = new Map<string, Entry>()
const listeners = new Set<() => void>()

export type ExternalMediaSignOptions = {
  postId?: string
  chatMessageId?: string
  ttlSeconds?: number
}

export type ExternalMediaSigner = (
  source: string,
  postIdOrOptions?: string | ExternalMediaSignOptions,
) => Promise<{ url: string; expiresIn?: number } | null>

function notify(): void {
  for (const l of [...listeners]) l()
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

async function defaultSignExternalMedia(
  source: string,
  postIdOrOptions?: string | ExternalMediaSignOptions,
): Promise<{ url: string; expiresIn?: number } | null> {
  if (!supabaseUrl || !supabaseAnonKey) return null

  const opts: ExternalMediaSignOptions = typeof postIdOrOptions === 'string'
    ? { postId: postIdOrOptions }
    : (postIdOrOptions ?? {})

  // Signed-in members present their Supabase JWT; signed-out visitors present
  // `supabaseAnonKey` so genuinely public B2 posts still play while college-only,
  // restricted ImageKit, and all chat assets fail closed with 404.
  let bearerToken = supabaseAnonKey
  if (supabase) {
    try {
      const { data: sessionData } = await supabase.auth.getSession()
      if (sessionData?.session?.access_token) {
        bearerToken = sessionData.session.access_token
      }
    } catch { /* fall back cleanly to anon key */ }
  }

  const endpoint = `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/get-media-url`
  const body: Record<string, unknown> = { mediaUrl: source }
  if (opts.postId) body.postId = opts.postId
  if (opts.chatMessageId) body.chatMessageId = opts.chatMessageId
  if (opts.ttlSeconds) body.ttlSeconds = opts.ttlSeconds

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
  return {
    url: payload.url,
    expiresIn: typeof payload.expiresIn === 'number' ? payload.expiresIn : EXTERNAL_FALLBACK_TTL_S,
  }
}

let activeExternalSigner: ExternalMediaSigner = defaultSignExternalMedia

/** Override external media signer (used by local mocked integration tests). */
export function setExternalMediaSignerForTest(signer?: ExternalMediaSigner): void {
  activeExternalSigner = signer ?? defaultSignExternalMedia
}

/** Sign one private ImageKit or Backblaze B2 media URL directly (used for ephemeral chat/view-once delivery). */
export function signExternalMediaUrl(
  source: string,
  options?: ExternalMediaSignOptions,
): Promise<{ url: string; expiresIn?: number } | null> {
  return activeExternalSigner(source, options)
}

/** Resolve one source: mint a signed URL (or cache pass-through). */
export function enqueueSignedMedia(source: string, postId?: string): Promise<void> {
  const hit = store.get(source)
  if (hit) {
    if (hit.url && hit.exp > Date.now()) return Promise.resolve()
    if (hit.pending) return hit.pending
  }

  const isLegacy = isSupabaseMediaBucketUrl(source)
  const isExternalSigned = !isLegacy && isRestrictedExternalMediaUrl(source)

  if (!isLegacy && !isExternalSigned) {
    store.set(source, { url: source, exp: Number.MAX_SAFE_INTEGER })
    notify()
    return Promise.resolve()
  }

  const pending = (async () => {
    try {
      if (isExternalSigned) {
        const signed = await activeExternalSigner(source, postId)
        if (!signed?.url) {
          store.set(source, { url: null, exp: 0 })
          return
        }
        const ttlMs = Math.max(10_000, (signed.expiresIn ?? EXTERNAL_FALLBACK_TTL_S) * 1000 - TTL_MARGIN_MS)
        // Temporary B2 & restricted ImageKit URLs NEVER enter persistent CacheStorage.
        store.set(source, { url: signed.url, exp: Date.now() + ttlMs })
        return
      }

      const path = objectPathOf(source)
      if (!path || !supabase) {
        store.set(source, { url: null, exp: 0 })
        return
      }
      const { data, error } = await supabase.storage.from('media').createSignedUrl(path, MEDIA_TTL_S)
      const raw = error || !data?.signedUrl ? null : data.signedUrl
      const real = raw ? (raw.startsWith('/') ? `${storageBaseUrl()}${raw}` : raw) : null
      if (!real) {
        store.set(source, { url: null, exp: 0 })
        return
      }
      const cached = await cachedMediaUrl(path)
      if (cached) {
        store.set(source, { url: cached, exp: Number.MAX_SAFE_INTEGER })
      } else {
        store.set(source, { url: real, exp: Date.now() + MEDIA_TTL_S * 1000 - TTL_MARGIN_MS })
        void warmMedia(path, real)
      }
    } catch {
      store.set(source, { url: null, exp: 0 })
    } finally {
      const e = store.get(source) ?? { url: null, exp: 0 }
      store.set(source, { url: e.url, exp: e.exp, pending: undefined })
      notify()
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
  return next?.url && next.exp > Date.now() ? next.url : null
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
    return requiresSignedMedia(u) && e !== undefined && (!e.url || e.exp <= Date.now()) && !e.pending
  })
  return {
    urls: list.map(u => {
      if (!requiresSignedMedia(u)) return u
      const e = store.get(u)
      return e?.url && e.exp > Date.now() ? e.url : ''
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
    return !e || (e.pending !== undefined) || (!e.url && e.exp > Date.now())
  })
  const blocked = list.some(u => {
    const e = store.get(u)
    return requiresSignedMedia(u) && e !== undefined && e.exp <= Date.now() && !e.pending
  })
  return {
    urls: list.map(u => {
      if (!requiresSignedMedia(u)) return u
      const e = store.get(u)
      return e?.url && e.exp > Date.now() ? e.url : ''
    }),
    ready: !missing,
    blocked,
    refresh,
  }
}

export function clearSignedMediaSession(): void {
  store.clear()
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
    if (hit && ((hit.url && hit.exp > Date.now()) || hit.pending)) continue
    void enqueueSignedMedia(source, postId)
    queued += 1
  }
}
