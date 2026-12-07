import type { CampusPost } from '../types'
import { canonicalMediaKey, probeAndWarmImage } from './mediaAspect'
import { peekUpstreamSignedMediaUrl, resolveSignedMediaList } from './signedMedia'

type NetworkInfo = {
  saveData?: boolean
  effectiveType?: string
  downlink?: number
}

const prefetchedPostWindows = new Map<string, number>()
const warmedVideoUrls = new Set<string>()
const pendingVideoQueue: string[] = []
let activeVideoWarmCount = 0
const activeWarmHandles = new Set<() => void>()
let visibilityHooked = false

const MAX_WARMED_VIDEO_URLS = 40
const VIDEO_WARM_TIMEOUT_MS = 2600

export function isConstrainedNetwork(): boolean {
  if (typeof navigator === 'undefined') return false
  const conn = (navigator as Navigator & { connection?: NetworkInfo }).connection
  if (!conn) return false
  if (conn.saveData) return true
  const eff = (conn.effectiveType ?? '').toLowerCase()
  return eff === 'slow-2g' || eff === '2g' || (typeof conn.downlink === 'number' && conn.downlink > 0 && conn.downlink < 1.2)
}

function getMaxWarmVideoSlots(): number {
  if (typeof window === 'undefined' || isConstrainedNetwork()) return 0
  const conn = (navigator as Navigator & { connection?: NetworkInfo }).connection
  const eff = (conn?.effectiveType ?? '').toLowerCase()
  return eff === '3g' ? 1 : 2
}

function stopAllActiveVideoWarmers(): void {
  pendingVideoQueue.length = 0
  for (const cleanup of [...activeWarmHandles]) cleanup()
}

function pumpVideoWarmQueue(): void {
  if (typeof document === 'undefined' || !document.body) return
  if (document.visibilityState === 'hidden' || isConstrainedNetwork()) {
    stopAllActiveVideoWarmers()
    return
  }

  const maxSlots = getMaxWarmVideoSlots()
  while (activeVideoWarmCount < maxSlots && pendingVideoQueue.length > 0) {
    const url = pendingVideoQueue.shift()
    if (!url || warmedVideoUrls.has(url)) continue

    warmedVideoUrls.add(url)
    if (warmedVideoUrls.size > MAX_WARMED_VIDEO_URLS) {
      const oldest = warmedVideoUrls.values().next().value
      if (oldest) warmedVideoUrls.delete(oldest)
    }

    activeVideoWarmCount += 1
    let settled = false
    const video = document.createElement('video')
    video.preload = 'auto'
    video.muted = true
    video.playsInline = true
    video.setAttribute('aria-hidden', 'true')
    video.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;'

    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanup = () => {
      if (settled) return
      settled = true
      activeWarmHandles.delete(cleanup)
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      video.removeEventListener('loadeddata', cleanup)
      video.removeEventListener('canplay', cleanup)
      video.removeEventListener('progress', onProgress)
      video.removeEventListener('error', cleanup)
      try {
        video.pause()
        video.removeAttribute('src')
        video.load()
        video.remove()
      } catch { /* ignore detached DOM */ }
      activeVideoWarmCount = Math.max(0, activeVideoWarmCount - 1)
      pumpVideoWarmQueue()
    }

    const onProgress = () => {
      try {
        if (video.buffered.length > 0 && video.buffered.end(0) >= 0.35) {
          cleanup()
        }
      } catch { /* ignore buffered read edge cases */ }
    }

    activeWarmHandles.add(cleanup)
    video.addEventListener('loadeddata', cleanup, { once: true })
    video.addEventListener('canplay', cleanup, { once: true })
    video.addEventListener('progress', onProgress)
    video.addEventListener('error', cleanup, { once: true })
    timer = setTimeout(cleanup, VIDEO_WARM_TIMEOUT_MS)

    try {
      document.body.appendChild(video)
      video.src = url
      video.load()
    } catch {
      cleanup()
    }
  }
}

/**
 * Warm the opening metadata + keyframe range bytes of an upcoming video.
 * On the Android APK (when `CampusVideoCache` native Media3 SimpleCache is
 * present), writes the first 512 KB directly to durable native LRU disk cache
 * keyed by canonical object path without spinning up WebView decoders.
 */
export function prewarmVideoStream(
  signedUrl: string | null | undefined,
  sourceKeyUrl?: string | null,
): void {
  if (!signedUrl || typeof document === 'undefined') return
  if (document.visibilityState === 'hidden' || isConstrainedNetwork()) return

  const nativeCache = (typeof window !== 'undefined'
    ? (window as Window & { CampusVideoCache?: { prewarm?: (u: string, k: string, b: number) => void } }).CampusVideoCache
    : undefined)
  const keyForCache = canonicalMediaKey(sourceKeyUrl || signedUrl)
  if (nativeCache?.prewarm && keyForCache && !keyForCache.includes('/chat/') && signedUrl.startsWith('https://')) {
    if (warmedVideoUrls.has(keyForCache)) return
    warmedVideoUrls.add(keyForCache)
    if (warmedVideoUrls.size > MAX_WARMED_VIDEO_URLS) {
      const oldest = warmedVideoUrls.values().next().value
      if (oldest) warmedVideoUrls.delete(oldest)
    }
    try {
      nativeCache.prewarm(signedUrl, keyForCache, 512 * 1024)
      return
    } catch { /* fall through to WebView warmer */ }
  }

  if (warmedVideoUrls.has(signedUrl) || pendingVideoQueue.includes(signedUrl)) return

  if (!visibilityHooked) {
    visibilityHooked = true
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') stopAllActiveVideoWarmers()
    })
  }

  pendingVideoQueue.push(signedUrl)
  if (pendingVideoQueue.length > 6) pendingVideoQueue.shift()
  pumpVideoWarmQueue()
}

/**
 * Bounded direction-aware lookahead warmer for Home Feed & tab switches.
 *
 * Preloads signed URLs + decodes upcoming post photos and video poster thumbnails,
 * AND pre-mints + pre-buffers opening video bytes ahead of viewport entry along
 * the active scroll direction.
 */
export function prefetchFeedWindow(
  posts: CampusPost[],
  anchorIndex: number,
  windowSize?: number,
  direction: 'down' | 'up' = 'down',
): void {
  if (!posts.length) return
  const constrained = isConstrainedNetwork()
  const count = windowSize ?? (constrained ? 2 : 5)
  const indices: number[] = []
  if (direction === 'down') {
    const start = Math.max(0, anchorIndex)
    const end = Math.min(posts.length, start + count)
    for (let i = start; i < end; i += 1) indices.push(i)
  } else {
    const end = Math.min(posts.length - 1, Math.max(0, anchorIndex))
    const start = Math.max(0, end - count + 1)
    for (let i = end; i >= start; i -= 1) indices.push(i)
  }

  for (let idxPos = 0; idxPos < indices.length; idxPos += 1) {
    const post = posts[indices[idxPos]]
    if (!post || !post.media?.length) continue
    const offset = idxPos
    const lastWarmedAt = prefetchedPostWindows.get(post.id) ?? 0
    if (Date.now() - lastWarmedAt < 30_000) continue
    prefetchedPostWindows.set(post.id, Date.now())

    // Trim oldest entries so long sessions never accumulate unbounded IDs.
    if (prefetchedPostWindows.size > 240) {
      const oldest = prefetchedPostWindows.keys().next().value
      if (oldest) prefetchedPostWindows.delete(oldest)
    }

    const isVideoEntry = post.kind === 'reel' || (post.media.length === 1 && /\.(mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i.test(post.media[0]))
    if (isVideoEntry) {
      // Warm lightweight thumbnail image so video aspect ratio & poster are ready cleanly.
      if (post.thumbnailUrl) {
        const thumbSrc = post.thumbnailUrl
        const videoSrc = post.media[0]
        void resolveSignedMediaList([thumbSrc], post.id).then(res => {
          const signedThumb = res.urls[0]
          if (signedThumb) {
            void probeAndWarmImage(signedThumb, [thumbSrc, videoSrc], 'poster')
          }
        }).catch(() => {})
      }
      // Pre-resolve video signed URL and buffer opening frames for upcoming un-mounted videos.
      // At anchorIndex === 0, the very first mounted eager video already streams directly via <ReelPlayer>,
      // so skip duplicating slot 0 and focus prewarm slots on #1/#2 ahead.
      const maxAheadVideoUrls = constrained ? 1 : 3
      const maxByteWarmAhead = constrained ? 0 : 2
      const shouldByteWarmHere = offset < maxByteWarmAhead && !(anchorIndex === 0 && offset === 0)
      if (offset < maxAheadVideoUrls && post.media[0]) {
        const videoSrc = post.media[0]
        const upstream = peekUpstreamSignedMediaUrl(videoSrc)
        if (upstream) {
          if (shouldByteWarmHere) prewarmVideoStream(upstream, videoSrc)
        } else {
          void resolveSignedMediaList([videoSrc], post.id).then(() => {
            const resolvedUpstream = peekUpstreamSignedMediaUrl(videoSrc)
            if (resolvedUpstream && shouldByteWarmHere) prewarmVideoStream(resolvedUpstream, videoSrc)
          }).catch(() => {})
        }
      }
      continue
    }

    // Image / multi-slide carousel post: sign and pre-decode first slide (plus 2nd when not on Save-Data).
    const maxSlides = constrained ? 1 : 2
    const targets = post.media.slice(0, maxSlides).filter(Boolean)
    if (!targets.length) continue
    void resolveSignedMediaList(targets, post.id).then(res => {
      res.urls.forEach((signedUrl, idx) => {
        if (!signedUrl) return
        void probeAndWarmImage(signedUrl, [targets[idx]])
      })
    }).catch(() => {})
  }
}

/**
 * Coalesced background warmer for Discover Reels (both idle app boot and swipe lookahead).
 * Batches poster & video signing + pre-buffers the next unstarted video frames.
 */
export function prefetchReelsWindow(
  reels: CampusPost[],
  anchorIndex = 0,
  includeAnchor = false,
  direction: 1 | -1 = 1,
): void {
  if (!reels.length) return
  const constrained = isConstrainedNetwork()
  const offsets = constrained
    ? (includeAnchor ? [0, direction * 1] : [direction * 1])
    : (includeAnchor ? [0, direction * 1, direction * 2] : [direction * 1, direction * 2, direction * 3, -direction * 1])

  const warmVideoBudget = constrained ? 0 : (includeAnchor ? 1 : 2)
  let warmVideoQueued = 0

  for (const offset of offsets) {
    const r = reels[anchorIndex + offset]
    if (!r) continue

    if (r.thumbnailUrl) {
      const thumbSrc = r.thumbnailUrl
      const videoSrc = r.media?.[0]
      void resolveSignedMediaList([thumbSrc], r.id).then(res => {
        if (res.urls[0]) void probeAndWarmImage(res.urls[0], [thumbSrc, videoSrc], 'poster')
      }).catch(() => {})
    }

    const videoSrc = r.media?.[0]
    if (!videoSrc) continue
    const shouldByteWarm = !constrained && warmVideoQueued < warmVideoBudget && (includeAnchor ? offset >= 0 : offset * direction > 0)
    if (shouldByteWarm) warmVideoQueued += 1

    const existing = peekUpstreamSignedMediaUrl(videoSrc)
    if (existing) {
      if (shouldByteWarm) prewarmVideoStream(existing, videoSrc)
    } else {
      void resolveSignedMediaList([videoSrc], r.id).then(() => {
        const resolvedUpstream = peekUpstreamSignedMediaUrl(videoSrc)
        if (resolvedUpstream && shouldByteWarm) prewarmVideoStream(resolvedUpstream, videoSrc)
      }).catch(() => {})
    }
  }
}

export function clearFeedPrefetchStateForTest(): void {
  prefetchedPostWindows.clear()
  warmedVideoUrls.clear()
  stopAllActiveVideoWarmers()
}
