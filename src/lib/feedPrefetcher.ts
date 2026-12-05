import type { CampusPost } from '../types'
import { probeAndWarmImage } from './mediaAspect'
import { prefetchSignedMedia, resolveSignedMediaList } from './signedMedia'

type NetworkInfo = {
  saveData?: boolean
  effectiveType?: string
  downlink?: number
}

const prefetchedPostWindows = new Map<string, number>()

export function isConstrainedNetwork(): boolean {
  if (typeof navigator === 'undefined') return false
  const conn = (navigator as Navigator & { connection?: NetworkInfo }).connection
  if (!conn) return false
  if (conn.saveData) return true
  const eff = (conn.effectiveType ?? '').toLowerCase()
  return eff === 'slow-2g' || eff === '2g' || (typeof conn.downlink === 'number' && conn.downlink > 0 && conn.downlink < 1.2)
}

/**
 * Bounded direction-aware lookahead warmer for Home Feed & tab switches.
 *
 * Preloads signed URLs + decodes upcoming post photos and video poster thumbnails,
 * AND pre-mints signed video URLs ahead of viewport entry in the active scroll direction
 * so `<video preload="auto">` can immediately begin HTTP Range buffering.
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
      // Pre-resolve video signed URL so mounted <ReelPlayer> elements can immediately begin
      // HTTP Range buffering in the scroll direction without waiting for URL signing.
      const maxAheadVideoUrls = constrained ? 1 : 3
      if (offset < maxAheadVideoUrls && post.media[0]) {
        prefetchSignedMedia([post.media[0]], 1, post.id)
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

export function clearFeedPrefetchStateForTest(): void {
  prefetchedPostWindows.clear()
}
