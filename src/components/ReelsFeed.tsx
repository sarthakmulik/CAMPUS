import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Bookmark, Building2, ExternalLink, Flag, Heart, MessageCircle, MoreHorizontal,
  Pause, Play, QrCode, Share2, ShieldCheck, Volume2, VolumeX,
} from 'lucide-react'
import type { SponsoredAd } from '../lib/ads'
import { CTA_LABELS, recordAdClick, recordAdImpression } from '../lib/ads'
import { safeHttpUrl } from '../lib/safeUrl'
import AdExitSheet from './ads/AdExitSheet'
import AdMediaPlayer from './ads/AdMediaPlayer'
import {
  type FeedCursor,
  fetchPostById, fetchReels, peekCachedReels, postLink, readCachedReels,
  toggleLike as dbToggleLike, copyToClipboard, friendlyMessage, initialsFor,
} from '../lib/db'
import type { CampusPost } from '../types'
import AvatarImage from './AvatarImage'
import * as bk from '../lib/bookmarks'
import { useSavedFlag } from '../lib/bookmarks'
import { getCachedMediaDims, recordMediaDims } from '../lib/mediaAspect'
import { prefetchReelsWindow } from '../lib/feedPrefetcher'
import {
  peekSignedMediaUrl,
  useSignedMedia,
  useSignedMediaUrl,
} from '../lib/signedMedia'
import {
  clearManualPauseForKey,
  coordinateReelsSlidePlayback,
  getAdaptivePreloadBudget,
  getPreferredVideoMuted,
  registerManagedVideo,
  setPlaybackSurface,
  setPreferredVideoMuted,
  subscribePlaybackResume,
  subscribeVideoMuted,
  toggleUserPlayback,
} from '../lib/videoPlaybackManager'
import { extractPostFeatures } from '../lib/algorithm/features'
import { rankReelsFeed } from '../lib/algorithm/ranker'
import { peekUserModel } from '../lib/algorithm/userModel'
import * as telemetry from '../lib/telemetry'
import { tapHaptic } from '../platform/haptics'
import CommentsSheet from './CommentsSheet'
import type { ShareTarget } from './chat/ShareContentSheet'

type ReelsFeedProps = {
  userId: string | null
  identity: { name: string; username: string; initials: string; avatarUrl?: string | null }
  requireAuth: (reason: string) => boolean
  flash: (message: string) => void
  onReport: (post: CampusPost) => void
  onCreateReel: () => void
  /** tap the author's avatar or name → open their profile (anonymous reels keep the author hidden) */
  onOpenAuthor: (profileId: string) => void
  /** share the reel INTO CAMPUS chats (opens the share sheet) instead of only copying a link */
  onShareContent?: (target: ShareTarget) => void
  /** deep-linked reel id — the stage slides to it (fetching it if needed) */
  autoOpenId?: string | null
  /** already-hydrated post tapped inline from Feed so Discover opens immediately */
  autoOpenPost?: CampusPost | null
  onAutoOpened?: () => void
  /** Sponsored Reels / Story ads targeting this viewer cleanly */
  sponsoredAds?: SponsoredAd[]
  onHideAd?: (id: string) => void
  onMuteBrand?: (brandId: string) => void
  onOpenBrand?: (slug: string, campaignId?: string | null) => void
}

const PAGE_SIZE = 8

/**
 * Discover page: an Instagram-Reels-style vertical feed. One snap-scrolled
 * full-height slide per reel, autoplaying the slide in view, tap to
 * pause/resume, double-tap to like (with a heart burst), right action rail,
 * caption + author overlay and a live progress line — everything reads its
 * numbers from the database (list_public_reels, migration 0004).
 */
export default function ReelsFeed({ userId, identity, requireAuth, flash, onReport, onCreateReel, onOpenAuthor, onShareContent, autoOpenId, autoOpenPost, onAutoOpened, sponsoredAds = [], onHideAd, onMuteBrand, onOpenBrand }: ReelsFeedProps) {
  const autoOpenIdRef = useRef(autoOpenId)
  autoOpenIdRef.current = autoOpenId
  const autoOpenPostRef = useRef(autoOpenPost ?? null)
  autoOpenPostRef.current = autoOpenPost ?? null

  const rankReelsList = useCallback((rows: CampusPost[], seedSuffix = ''): CampusPost[] => {
    const consent = telemetry.peekConsentState()
    const model = peekUserModel(userId ?? 'anon')
    return rankReelsFeed(rows, {
      model,
      personalizationEnabled: consent.personalizationEnabled,
      pinnedReelId: autoOpenIdRef.current,
      seedKey: `reels:${new Date().toISOString().slice(0, 10)}${seedSuffix}`,
    }).map(r => r.post)
  }, [userId])

  const initialCached = peekCachedReels(PAGE_SIZE)
  const [reels, setReels] = useState<CampusPost[]>(() => {
    const base = initialCached?.length ? rankReelsList(initialCached) : []
    if (autoOpenPost && (!autoOpenId || autoOpenPost.id === autoOpenId)) {
      return [autoOpenPost, ...base.filter(r => r.id !== autoOpenPost.id)]
    }
    return base
  })
  const [loading, setLoading] = useState(() => !autoOpenPost && !(initialCached && initialCached.length > 0))
  const [error, setError] = useState<string | null>(null)
  const [muted, setMuted] = useState(() => getPreferredVideoMuted())
  const [activeIndex, setActiveIndex] = useState(0)
  const [swipeDir, setSwipeDir] = useState<1 | -1>(1)
  const prevActiveIndexRef = useRef(0)
  const hydratedFromCacheRef = useRef(Boolean(initialCached?.length))

  useEffect(() => {
    if (activeIndex !== prevActiveIndexRef.current) {
      setSwipeDir(activeIndex >= prevActiveIndexRef.current ? 1 : -1)
      prevActiveIndexRef.current = activeIndex
    }
  }, [activeIndex])

  // Ensure Reels holds exclusive video playback ownership while mounted.
  useEffect(() => {
    setPlaybackSurface('reels')
    const unsubMute = subscribeVideoMuted(setMuted)
    return () => {
      unsubMute()
      setPlaybackSurface('feed')
    }
  }, [])
  const [moreMenuFor, setMoreMenuFor] = useState<string | null>(null)
  const [commentsFor, setCommentsFor] = useState<CampusPost | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const nextPage = useRef(0)
  const lastCursorRef = useRef<FeedCursor | null>(null)
  const hasMore = useRef(true)
  const fetching = useRef(false)
  const prevUserIdRef = useRef<string | null>(userId)
  const activeWatchRef = useRef<{ post: CampusPost; enteredAt: number } | null>(null)

  const recordReelDwell = useCallback((post: CampusPost, enteredAt: number) => {
    const ms = Date.now() - enteredAt
    if (ms < 350) return
    const features = extractPostFeatures(post)
    telemetry.recordBehavioralSignal({
      signalType: ms >= 8000 ? 'reel_complete' : ms < 1300 ? 'reel_skip' : 'reel_watch',
      targetKind: 'reel',
      targetId: post.id,
      topics: features.topics,
      hashtags: features.hashtags,
      authorKey: post.anonymous ? null : post.handle,
      anonymous: Boolean(post.anonymous),
      format: 'reel',
      dwellMs: ms,
      surface: 'reels',
      context: { hasMedia: true },
    })
  }, [])

  const loadPage = useCallback(async () => {
    if (fetching.current) return
    if (!hasMore.current) return
    fetching.current = true
    const offset = nextPage.current * PAGE_SIZE
    let cachePainted = hydratedFromCacheRef.current
    if (offset === 0 && !cachePainted) {
      const memCached = peekCachedReels(PAGE_SIZE)
      const durCached = memCached?.length ? memCached : await readCachedReels(PAGE_SIZE)
      if (durCached.length > 0) {
        cachePainted = true
        hydratedFromCacheRef.current = true
        setReels(current => current.length === 0 ? rankReelsList(durCached) : current)
        setLoading(false)
      }
    }
    try {
      const activeCursor = offset === 0 ? null : lastCursorRef.current
      const rows = await fetchReels(PAGE_SIZE, offset, activeCursor)
      nextPage.current += 1
      hasMore.current = rows.length === PAGE_SIZE
      const tail = rows[rows.length - 1]
      if (tail?.createdAt && tail.id) {
        lastCursorRef.current = { createdAt: tail.createdAt, id: tail.id }
      }
      setReels(current => {
        if (offset === 0 && cachePainted) {
          hydratedFromCacheRef.current = false
          const byId = new Map(rows.map(r => [r.id, r]))
          const updatedExisting = current
            .map(c => byId.get(c.id) ?? c)
          const unseen = rows.filter(r => !current.some(c => c.id === r.id))
          const rankedUnseen = unseen.length ? rankReelsList(unseen, ':refresh') : []
          return current.length > 0 ? [...updatedExisting, ...rankedUnseen] : rankReelsList(rows)
        }
        const fresh = rows.filter(row => !current.some(c => c.id === row.id))
        if (current.length === 0) {
          return rankReelsList(fresh)
        }
        // Preserve already-viewed prefix [0..activeIndex], rank remaining unseen tail
        const rankedTail = rankReelsList(fresh, `:${offset}`)
        return [...current, ...rankedTail]
      })
      // hydrate which of these reels the member actually bookmarked
      void bk.syncPostSaves(rows).catch(() => undefined)
      setError(null)
    } catch (err) {
      if (!cachePainted) {
        setError(friendlyMessage(err))
        hasMore.current = false
      }
    } finally {
      fetching.current = false
      setLoading(false)
    }
  }, [rankReelsList])

  useEffect(() => {
    if (prevUserIdRef.current !== userId) {
      prevUserIdRef.current = userId
      nextPage.current = 0
      lastCursorRef.current = null
      hasMore.current = true
      hydratedFromCacheRef.current = false
      const nextCached = peekCachedReels(PAGE_SIZE)
      setReels(nextCached?.length ? rankReelsList(nextCached) : [])
      setActiveIndex(0)
      setLoading(!(nextCached && nextCached.length > 0))
      if (nextCached?.length) hydratedFromCacheRef.current = true
    }
    void loadPage()
  }, [userId, loadPage, rankReelsList])

  // Direction-aware Reels lookahead prefetch: batch-sign posters + upcoming
  // video signed URLs and warm opening keyframes along the swipe direction.
  useEffect(() => {
    prefetchReelsWindow(reels, activeIndex, true, swipeDir)
  }, [activeIndex, swipeDir, reels])

  // Track watch completion / skip when changing active reel or leaving Reels
  useEffect(() => {
    const active = reels[activeIndex] ?? null
    if (activeWatchRef.current && activeWatchRef.current.post.id !== active?.id) {
      recordReelDwell(activeWatchRef.current.post, activeWatchRef.current.enteredAt)
      activeWatchRef.current = null
    }
    if (active && (!activeWatchRef.current || activeWatchRef.current.post.id !== active.id)) {
      activeWatchRef.current = { post: active, enteredAt: Date.now() }
    }
  }, [activeIndex, reels, recordReelDwell])

  useEffect(() => () => {
    if (activeWatchRef.current) {
      recordReelDwell(activeWatchRef.current.post, activeWatchRef.current.enteredAt)
      activeWatchRef.current = null
    }
  }, [recordReelDwell])

  // deep link or Feed tap: promote pre-loaded Feed reel or fetch & land immediately.
  useEffect(() => {
    if (!autoOpenId) return
    const seeded = autoOpenPostRef.current
    if (loading && !seeded) return
    let cancelled = false
    const scrollToIndex = (index: number) => {
      requestAnimationFrame(() => {
        const stage = stageRef.current
        if (stage) { stage.scrollTop = index * stage.clientHeight; setActiveIndex(index) }
        onAutoOpened?.()
      })
    }
    if (seeded && seeded.id === autoOpenId) {
      setReels(current => [seeded, ...current.filter(r => r.id !== seeded.id)])
      setLoading(false)
      scrollToIndex(0)
      return
    }
    const existing = reels.findIndex(r => r.id === autoOpenId)
    if (existing >= 0) { scrollToIndex(existing); return }
    void (async () => {
      try {
        const post = await fetchPostById(autoOpenId)
        if (cancelled) return
        if (!post) { flash('That reel is not available — it may have been deleted.'); onAutoOpened?.(); return }
        if (post.kind !== 'reel') { flash('That link points to a post, not a reel.'); onAutoOpened?.(); return }
        setReels(current => current.some(r => r.id === post.id) ? current : [post, ...current])
        scrollToIndex(0)
      } catch (err) {
        if (!cancelled) flash(friendlyMessage(err))
        onAutoOpened?.()
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOpenId, loading])

  const retry = () => {
    nextPage.current = 0
    lastCursorRef.current = null
    hasMore.current = true
    setReels([])
    setLoading(true)
    void loadPage()
  }

  const onStageScroll = () => {
    const stage = stageRef.current
    if (!stage || reels.length === 0) return
    const index = Math.round(stage.scrollTop / stage.clientHeight)
    setActiveIndex(clampInt(index, 0, reels.length - 1))
    if (index >= reels.length - 4) void loadPage()
  }

  const likeReel = async (post: CampusPost, forceLike = false) => {
    if (!userId) { requireAuth('like reels'); return }
    const target = reels.find(r => r.id === post.id)
    if (!target) return
    if (forceLike && target.liked) return // already liked: a double-tap never un-likes
    const nextLiked = forceLike ? true : !target.liked
    if (nextLiked) tapHaptic(8)
    setReels(current => current.map(r => r.id === post.id
      ? { ...r, liked: nextLiked, likes: r.likes + (nextLiked ? 1 : -1) }
      : r))
    try {
      await dbToggleLike(post.id, userId, nextLiked)
      const f = extractPostFeatures(post)
      telemetry.recordBehavioralSignal({
        signalType: nextLiked ? 'like' : 'unlike',
        targetKind: 'reel',
        targetId: post.id,
        topics: f.topics,
        hashtags: f.hashtags,
        authorKey: post.anonymous ? null : post.handle,
        anonymous: Boolean(post.anonymous),
        format: 'reel',
        surface: 'reels',
      })
    } catch (err) {
      setReels(current => current.map(r => r.id === post.id ? { ...r, liked: target.liked, likes: target.likes } : r))
      flash(friendlyMessage(err))
    }
  }

  const openReelComments = (post: CampusPost) => {
    if (!requireAuth('join the conversation')) return
    const f = extractPostFeatures(post)
    telemetry.recordBehavioralSignal({
      signalType: 'comment',
      targetKind: 'reel',
      targetId: post.id,
      topics: f.topics,
      hashtags: f.hashtags,
      authorKey: post.anonymous ? null : post.handle,
      anonymous: Boolean(post.anonymous),
      format: 'reel',
      surface: 'reels',
    })
    setCommentsFor(post)
  }

  const saveReel = (post: CampusPost) => {
    if (!requireAuth('bookmark reels')) return
    // persisted through the shared saved store (post_bookmarks row keyed to
    // this reel) — optimistic flip, rollback + honest toast on failure
    const f = extractPostFeatures(post)
    telemetry.recordBehavioralSignal({
      signalType: 'save',
      targetKind: 'reel',
      targetId: post.id,
      topics: f.topics,
      hashtags: f.hashtags,
      authorKey: post.anonymous ? null : post.handle,
      anonymous: Boolean(post.anonymous),
      format: 'reel',
      surface: 'reels',
    })
    bk.toggleSaved('reel', post.id).catch(err => flash(friendlyMessage(err)))
  }

  /** share: open the CAMPUS share sheet (send into chats) when wired —
   *  otherwise the legacy native-share/clipboard hand-off */
  const shareReel = (post: CampusPost) => {
    if (!requireAuth('share reels')) return
    const f = extractPostFeatures(post)
    telemetry.recordBehavioralSignal({
      signalType: 'share',
      targetKind: 'reel',
      targetId: post.id,
      topics: f.topics,
      hashtags: f.hashtags,
      authorKey: post.anonymous ? null : post.handle,
      anonymous: Boolean(post.anonymous),
      format: 'reel',
      surface: 'reels',
    })
    if (onShareContent) {
      onShareContent({
        kind: 'reel',
        id: post.id,
        title: post.body.trim().slice(0, 110) || 'Reel',
        subtitle: post.anonymous ? 'Anonymous reel' : `by ${post.author}`,
        image: post.media?.[0] ?? null,
      })
      return
    }
    void copyCaption(post)
  }

  const copyCaption = async (post: CampusPost) => {
    if (!requireAuth('share reels')) return
    const url = postLink(post.id)
    const nav = navigator as Navigator & { share?: (data: { title?: string; text?: string; url?: string }) => Promise<void> }
    if (nav.share) {
      try {
        await nav.share({ title: 'CAMPUS', text: post.body.trim() ? `${post.author}: ${post.body.trim().slice(0, 90)}` : `A reel by ${post.author} on CAMPUS`, url })
        return
      } catch {
        // sheet dismissed — fall through to copying the link
      }
    }
    const failure = await copyToClipboard(url)
    flash(failure ?? 'Reel link copied — paste it anywhere to share.')
  }

  if (loading && reels.length === 0) {
    return (
      <div className="reels-stage">
        <div className="reels-status"><div className="reels-spinner" aria-hidden="true"/><span>Loading reels…</span></div>
      </div>
    )
  }

  if (error && reels.length === 0) {
    return (
      <div className="reels-stage">
        <div className="reels-status error">
          <b>Reels could not load.</b>
          <p>{error}</p>
          <button className="reels-retry" onClick={retry}>Try again</button>
        </div>
      </div>
    )
  }

  const feedSlots = useMemo(() => {
    const out: Array<{ kind: 'reel'; post: CampusPost } | { kind: 'ad'; ad: SponsoredAd }> =
      reels.map(post => ({ kind: 'reel', post }))
    if (sponsoredAds.length > 0 && out.length >= 2) {
      out.splice(2, 0, { kind: 'ad', ad: sponsoredAds[0] })
    }
    return out
  }, [reels, sponsoredAds])

  return (
    <div className="reels-stage" ref={stageRef} onScroll={onStageScroll}>
      {reels.length === 0
        ? <div className="reels-status"><b>No reels yet</b><span>Be the first to post a reel to your campus.</span><button className="reels-retry" onClick={onCreateReel}>Post a reel</button></div>
        : feedSlots.map((slot, index) => {
            if (slot.kind === 'ad') {
              return (
                <SponsoredReelSlide
                  key={`reel-ad-${slot.ad.id}`}
                  ad={slot.ad}
                  active={index === activeIndex}
                  muted={muted}
                  onToggleMute={() => setPreferredVideoMuted(!muted)}
                  onHide={() => onHideAd?.(slot.ad.id)}
                  onMuteBrand={onMuteBrand}
                  onOpenBrand={onOpenBrand}
                  flash={flash}
                />
              )
            }
            const post = slot.post
            const budget = getAdaptivePreloadBudget()
            const diff = index - activeIndex
            const aheadRank = diff * swipeDir
            const nearWindow = index === activeIndex
              || (aheadRank > 0 && aheadRank <= (budget.constrained ? 2 : 3))
              || (aheadRank === -1)
            const slidePreload: 'none' | 'metadata' | 'auto' =
              index === activeIndex
                ? 'auto'
                : aheadRank === 1 && budget.maxAutoUpcoming >= 1
                  ? 'auto'
                  : aheadRank === 2 && budget.maxAutoUpcoming >= 2
                    ? 'auto'
                    : nearWindow
                      ? 'metadata'
                      : 'none'
            return (
              <ReelSlide
                key={post.id}
                post={post}
                active={index === activeIndex}
                near={nearWindow}
                preloadMode={slidePreload}
                muted={muted}
                onToggleMute={() => setPreferredVideoMuted(!muted)}
                onLikeTap={forceLike => void likeReel(post, forceLike)}
                onToggleLike={() => void likeReel(post)}
                onSave={() => saveReel(post)}
                onComment={() => openReelComments(post)}
                onShare={() => shareReel(post)}
                onReport={() => onReport(post)}
                menuOpen={moreMenuFor === post.id}
                onMenu={() => setMoreMenuFor(current => current === post.id ? null : post.id)}
                onMenuClose={() => setMoreMenuFor(null)}
                onOpenAuthor={onOpenAuthor}
              />
            )
          })}
      {loading && reels.length > 0 && <div className="reels-loading-more"><div className="reels-spinner small" aria-hidden="true"/></div>}

      {commentsFor && (
        <CommentsSheet
          theme="dark"
          post={commentsFor}
          userId={userId}
          identity={identity}
          requireAuth={requireAuth}
          onClose={() => setCommentsFor(null)}
          onCountChange={count => setReels(current => current.map(r => r.id === commentsFor.id ? { ...r, comments: count } : r))}
        />
      )}
    </div>
  )
}

function clampInt(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

/* -------------------------------------------------------------------------- */

type ReelSlideProps = {
  post: CampusPost
  active: boolean
  /** 1 above + active + 2 below — only these mount/buffer video */
  near: boolean
  preloadMode: 'auto' | 'metadata' | 'none'
  muted: boolean
  onToggleMute: () => void
  onLikeTap: (forceLike: boolean) => void
  onToggleLike: () => void
  onSave: () => void
  onComment: () => void
  onShare: () => void
  onReport: () => void
  menuOpen: boolean
  onMenu: () => void
  onMenuClose: () => void
  /** tap the author's avatar or name → open their profile */
  onOpenAuthor: (profileId: string) => void
}

function ReelSlide({
  post, active, near, preloadMode, muted, onToggleMute, onLikeTap, onToggleLike, onSave,
  onComment, onShare, onReport, menuOpen, onMenu, onMenuClose, onOpenAuthor,
}: ReelSlideProps) {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const instanceId = useId()
  const slideId = `reels:${post.id}:${instanceId}`
  const [playing, setPlaying] = useState(false)
  const [pausedByUser, setPausedByUser] = useState(false)
  const [tapPulse, setTapPulse] = useState<'play' | null>(null)
  const [buffering, setBuffering] = useState(false)
  const [showBuffering, setShowBuffering] = useState(false)
  const [frameReady, setFrameReady] = useState(false)
  const [progress, setProgress] = useState(0)
  const [bursts, setBursts] = useState<{ id: number; x: number; y: number }[]>([])
  const burstId = useRef(0)
  const lastTap = useRef(0)
  const tapTimer = useRef<number | null>(null)
  const pulseTimer = useRef<number | null>(null)
  // one truth for the saved state: the shared persisted saved store
  const saved = useSavedFlag('reel', post.id)

  // 0051: private media bucket — resolve the reel source through a signed URL.
  // Far slides never mint or mount a <video>: a page of 8 would otherwise hold
  // 0051 + 0081: resolve private B2 / Supabase media & optional poster through signed delivery.
  // Far slides never mint or mount a <video>.
  const mediaSigned = useSignedMedia(near ? post.media ?? null : null, post.id)
  const thumbSigned = useSignedMediaUrl(near ? post.thumbnailUrl ?? null : null, post.id)
  const [dims, setDims] = useState(() => getCachedMediaDims([post.thumbnailUrl, post.media?.[0]]))
  const [videoFailed, setVideoFailed] = useState(false)
  const retriedRef = useRef(false)
  useEffect(() => {
    retriedRef.current = false
    setVideoFailed(false)
    setBuffering(false)
    setShowBuffering(false)
    setTapPulse(null)
    setFrameReady(false)
    setDims(getCachedMediaDims([post.thumbnailUrl, post.media?.[0]]))
  }, [post.id, post.thumbnailUrl, post.media])

  useEffect(() => {
    const waitingNow = active && !pausedByUser && buffering && !videoFailed && !frameReady
    if (!waitingNow) {
      setShowBuffering(false)
      return
    }
    const timer = window.setTimeout(() => setShowBuffering(true), 280)
    return () => window.clearTimeout(timer)
  }, [active, pausedByUser, buffering, videoFailed, frameReady])
  const src = mediaSigned.ready && mediaSigned.urls.length > 0 ? mediaSigned.urls[0] : ''
  const isLandscape = Boolean(dims && dims.ratio >= 0.96)
  const initials = post.anonymous ? '' : initialsFor(post.author, post.handle.replace('@', ''))

  useEffect(() => {
    if (videoRef.current) videoRef.current.muted = muted
  }, [muted])

  useEffect(() => {
    if (!src) return
    return registerManagedVideo({
      id: slideId,
      mediaKey: post.id,
      surface: 'reels',
      allowAutoplay: active,
      getVideo: () => videoRef.current,
      getContainer: () => frameRef.current,
      onPlayStateChange: isPlaying => setPlaying(isPlaying),
      onAutoplayBlocked: () => setPausedByUser(true),
    })
  }, [slideId, post.id, src, active])

  useEffect(() => {
    if (!active) {
      setPausedByUser(false)
      clearManualPauseForKey(post.id)
    }
  }, [active, post.id])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !src) return
    if (video.readyState >= 2) {
      setFrameReady(true)
      setBuffering(false)
    }
    if (preloadMode === 'none') return
    video.preload = preloadMode
    if (video.readyState === 0 && video.networkState !== 2) {
      try { video.load() } catch { /* ignore */ }
    }
  }, [src, preloadMode])

  useEffect(() => {
    const canPlay = active && Boolean(src) && !videoFailed
    if (canPlay && !pausedByUser && (videoRef.current?.readyState ?? 0) < 3) {
      setBuffering(true)
    } else if (!canPlay || pausedByUser) {
      setBuffering(false)
    }
    coordinateReelsSlidePlayback(slideId, canPlay, pausedByUser)
    return subscribePlaybackResume(() => {
      coordinateReelsSlidePlayback(slideId, canPlay, pausedByUser)
    })
  }, [slideId, active, src, videoFailed, pausedByUser])

  useEffect(() => () => {
    if (tapTimer.current) window.clearTimeout(tapTimer.current)
    if (pulseTimer.current) window.clearTimeout(pulseTimer.current)
  }, [])

  const togglePlay = () => {
    const video = videoRef.current
    if (!video) return
    const willPause = !video.paused
    setPausedByUser(willPause)
    if (pulseTimer.current) {
      window.clearTimeout(pulseTimer.current)
      pulseTimer.current = null
    }
    if (!willPause) {
      setTapPulse('play')
      pulseTimer.current = window.setTimeout(() => setTapPulse(null), 480)
    } else {
      setTapPulse(null)
    }
    toggleUserPlayback(slideId)
  }

  const spawnBurst = (x: number, y: number) => {
    const id = ++burstId.current
    setBursts(current => [...current, { id, x, y }])
    window.setTimeout(() => setBursts(current => current.filter(burst => burst.id !== id)), 800)
  }

  // Instagram gesture: one tap toggles play/pause (after a short grace
  // period), a quick second tap likes the reel with a heart burst.
  const onVideoTap = (event: React.MouseEvent<HTMLVideoElement>) => {
    const now = Date.now()
    if (now - lastTap.current < 220) {
      if (tapTimer.current) { window.clearTimeout(tapTimer.current); tapTimer.current = null }
      lastTap.current = 0
      const rect = event.currentTarget.getBoundingClientRect()
      spawnBurst(event.clientX - rect.left, event.clientY - rect.top)
      onLikeTap(true)
      if (!playing) togglePlay()
    } else {
      lastTap.current = now
      if (tapTimer.current) window.clearTimeout(tapTimer.current)
      tapTimer.current = window.setTimeout(togglePlay, 220)
    }
  }

  const onTimeUpdate = () => {
    const video = videoRef.current
    if (!video || !Number.isFinite(video.duration) || video.duration === 0) return
    setProgress(video.currentTime / video.duration * 100)
  }

  const stop = (event: React.MouseEvent) => event.stopPropagation()

  return (
    <div className="reel-slide" onClick={onMenuClose}>
      <div
        ref={frameRef}
        className="reel-frame"
        tabIndex={0}
        onKeyDown={event => {
          if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); togglePlay() }
        }}
      >
        {thumbSigned.url && (
          <img
            className={`reel-slide-poster${isLandscape ? ' landscape-backdrop' : ''}`}
            src={thumbSigned.url}
            alt=""
            decoding="async"
            aria-hidden="true"
            onLoad={e => {
              const img = e.currentTarget
              const recorded = recordMediaDims([post.thumbnailUrl, post.media?.[0]], img.naturalWidth, img.naturalHeight, 'poster')
              if (recorded) setDims(recorded)
            }}
          />
        )}
        {src && !videoFailed && !mediaSigned.blocked
          ? <video
              ref={videoRef}
              className={`reel-slide-video${frameReady ? ' ready' : ''}${isLandscape ? ' landscape' : ''}`}
              src={src}
              poster={thumbSigned.url || undefined}
              preload={preloadMode}
              loop
              playsInline
              muted={muted}
              onLoadedMetadata={e => {
                const v = e.currentTarget
                const recorded = recordMediaDims([post.thumbnailUrl, post.media?.[0]], v.videoWidth, v.videoHeight, 'video')
                if (recorded) setDims(recorded)
              }}
              onTimeUpdate={onTimeUpdate}
              onLoadedData={() => { setFrameReady(true); setBuffering(false) }}
              onCanPlay={() => { setFrameReady(true); setBuffering(false) }}
              onWaiting={() => { if (active && !pausedByUser) setBuffering(true) }}
              onPlaying={() => { setPlaying(true); setPausedByUser(false); setFrameReady(true); setBuffering(false) }}
              onPlay={() => { setPlaying(true); setPausedByUser(false) }}
              onPause={() => { setPlaying(false); setBuffering(false) }}
              onClick={onVideoTap}
              onError={() => {
                const source = post.media?.[0]
                if (!retriedRef.current && source) {
                  retriedRef.current = true
                  void mediaSigned.refresh(source).then(() => {
                    if (!peekSignedMediaUrl(source)) setVideoFailed(true)
                  })
                } else {
                  setVideoFailed(true)
                }
              }}
            />
          : mediaSigned.ready && near
            ? <div className="reel-video-missing"><span>This reel is unavailable right now.</span></div>
            : null}

        {active && !pausedByUser && buffering && !videoFailed && !frameReady && (
          <span className="reel-buffer-bar" aria-hidden="true"/>
        )}
        {active && !pausedByUser && showBuffering && !videoFailed && !frameReady && (
          <span className="reel-buffering-pill" aria-label="Loading reel"><span className="reels-spinner small" aria-hidden="true"/></span>
        )}
        {active && pausedByUser && src && <span className="reel-big-play" aria-hidden="true"><Play size={26} fill="currentColor" strokeWidth={1.75}/></span>}
        {active && !pausedByUser && tapPulse === 'play' && src && (
          <span className="reel-big-play is-pulse" aria-hidden="true"><Pause size={24} fill="currentColor" strokeWidth={1.75}/></span>
        )}

        {bursts.map(burst => (
          <span key={burst.id} className="reel-heart-burst" style={{ left: burst.x, top: burst.y }} aria-hidden="true">
            <Heart size={92} fill="currentColor"/>
          </span>
        ))}

        {/* legibility gradients, top and bottom */}
        <div className="reel-shade top" aria-hidden="true"/>
        <div className="reel-shade" aria-hidden="true"/>

        {/* top bar: mute */}
        <div className="reel-top" onClick={stop}>
          <button className="reel-mute" onClick={onToggleMute} aria-label={muted ? 'Unmute' : 'Mute'}>
            {muted ? <VolumeX size={16}/> : <Volume2 size={16}/>}
          </button>
        </div>

        {/* right action rail */}
        <div className="reel-rail" onClick={stop}>
          <div className="reel-rail-item">
            <button className={post.liked ? 'liked' : ''} onClick={onToggleLike} aria-label={`Like reel (${post.likes})`}>
              <Heart size={27} fill={post.liked ? 'currentColor' : 'none'}/>
            </button>
            <span>{post.likes}</span>
          </div>
          <div className="reel-rail-item">
            <button onClick={onComment} aria-label={`Replies (${post.comments})`}>
              <MessageCircle size={26}/>
            </button>
            <span>{post.comments}</span>
          </div>
          <div className="reel-rail-item">
            <button onClick={onShare} aria-label="Share reel"><Share2 size={25}/></button>
          </div>
          <div className="reel-rail-item">
            <button className={saved ? 'saved' : ''} onClick={onSave} aria-label={saved ? 'Remove saved reel' : 'Save reel'}>
              <Bookmark size={25} fill={saved ? 'currentColor' : 'none'}/>
            </button>
          </div>
          <div className="reel-rail-item">
            <button onClick={onMenu} aria-label="More options"><MoreHorizontal size={26}/></button>
          </div>
        </div>

        {menuOpen && (
          <div className="reel-more-pop" onClick={stop}>
            <button onClick={onReport}><Flag size={15}/> Report reel</button>
            <button onClick={onShare}><Share2 size={15}/> Share reel link</button>
          </div>
        )}

        {/* caption + author overlay */}
        <div className="reel-info" onClick={stop}>
          <button
            className={`reel-info-avatar reel-author-link ${post.anonymous ? 'anonymous' : ''}`}
            onClick={() => { if (!post.anonymous && post.authorId) onOpenAuthor(post.authorId) }}
            aria-label={post.anonymous ? 'Anonymous reel' : `Open ${post.author}'s profile`}
            tabIndex={post.anonymous || !post.authorId ? -1 : 0}
          >
            {post.anonymous
              ? '😳'
              : <AvatarImage src={post.authorAvatar} fallback={initials} />}
          </button>
          <div className="reel-meta">
            <div className="reel-meta-line">
              <button
                className="reel-author-link reel-author-name"
                onClick={() => { if (!post.anonymous && post.authorId) onOpenAuthor(post.authorId) }}
                aria-label={post.anonymous ? 'Anonymous reel' : `Open ${post.author}'s profile`}
                tabIndex={post.anonymous || !post.authorId ? -1 : 0}
              >
                {post.anonymous ? 'Anonymous' : post.author}
              </button>
              {post.college && <span className="reel-college-chip">{post.college}</span>}
              {/* 0049/0052: a college-only reel announces its scope, same badge
                  as posts (dark-overlay variant is styled in styles.onboarding) */}
              {post.audience === 'college' && <span className="badge audience-badge reel-audience-chip"><Building2 size={11}/> My College</span>}
              <span className="reel-time">{post.time}</span>
              {post.editedAt && <span className="reel-time">· edited</span>}
            </div>
            {post.body && <p className="reel-caption">{post.body}</p>}
          </div>
        </div>

        <div className="reel-progressline" aria-hidden="true"><i style={{ width: `${progress}%` }}/></div>
      </div>
    </div>
  )
}

function SponsoredReelSlide({
  ad,
  active,
  muted,
  onToggleMute,
  onHide,
  onMuteBrand,
  onOpenBrand,
  flash,
}: {
  ad: SponsoredAd
  active: boolean
  muted: boolean
  onToggleMute: () => void
  onHide: () => void
  onMuteBrand?: (brandId: string) => void
  onOpenBrand?: (slug: string, campaignId?: string | null) => void
  flash: (msg: string) => void
}) {
  const [controlsOpen, setControlsOpen] = useState(false)
  const impressedRef = useRef(false)
  const displayId = useMemo(
    () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random()}`),
    [],
  )

  useEffect(() => {
    if (!active || impressedRef.current) return
    const t = window.setTimeout(() => {
      if (!impressedRef.current) {
        impressedRef.current = true
        void recordAdImpression(ad.id, displayId)
      }
    }, 1000)
    return () => window.clearTimeout(t)
  }, [active, ad.id, displayId])

  const initials = ad.advertiser_name.trim().split(/\s+/).filter(Boolean).map(p => p[0]).slice(0, 2).join('').toUpperCase() || 'SP'
  const brandSlug = ad.brand_qr_slug || ad.brand_handle || ad.campaign_qr_slug || null
  const safeDest = safeHttpUrl(ad.destination_url)

  return (
    <div className="reel-slide ad-reel-slide">
      <div className="reel-frame">
        <AdMediaPlayer
          kind={ad.creative_kind}
          src={ad.creative_url}
          thumbSrc={ad.creative_thumb_url}
          alt={ad.headline}
          className="reel-video"
          width={1080}
          controls={false}
          autoPlay={active && ad.creative_kind === 'video'}
          loop
          muted={muted}
        />

        <div className="reel-shade top" aria-hidden="true"/>
        <div className="reel-shade" aria-hidden="true"/>

        <div className="reel-top">
          <span className="badge ad-sponsored-badge">Sponsored · {ad.ad_format === 'story' ? 'Story' : 'Reels Ad'}</span>
          {ad.creative_kind === 'video' && (
            <button className="reel-mute" onClick={onToggleMute} aria-label={muted ? 'Unmute' : 'Mute'}>
              {muted ? <VolumeX size={16}/> : <Volume2 size={16}/>}
            </button>
          )}
        </div>

        <div className="reel-rail">
          {brandSlug && (
            <div className="reel-rail-item">
              <button onClick={() => onOpenBrand?.(brandSlug, ad.id)} aria-label="Brand QR Pass">
                <QrCode size={25}/>
              </button>
              <span>QR</span>
            </div>
          )}
          <div className="reel-rail-item">
            <button onClick={() => setControlsOpen(true)} aria-label="Ad controls and hide options">
              <MoreHorizontal size={26}/>
            </button>
          </div>
        </div>

        <div className="reel-info">
          <button
            type="button"
            className="reel-info-avatar reel-author-link"
            onClick={() => (brandSlug && onOpenBrand ? onOpenBrand(brandSlug, ad.id) : setControlsOpen(true))}
          >
            {ad.advertiser_logo_url ? <img src={ad.advertiser_logo_url} alt=""/> : initials}
          </button>
          <div className="reel-meta">
            <div className="reel-meta-line">
              <button
                type="button"
                className="reel-author-link reel-author-name"
                onClick={() => (brandSlug && onOpenBrand ? onOpenBrand(brandSlug, ad.id) : setControlsOpen(true))}
              >
                {ad.brand_name || ad.advertiser_name}
                {ad.brand_verified && <ShieldCheck size={14} style={{ marginLeft: 4 }}/>}
              </button>
              <span className="reel-college-chip">Sponsored</span>
            </div>
            <p className="reel-caption">{ad.headline} — {ad.description}</p>
            {safeDest && (
              <a
                className="ad-primary"
                style={{ marginTop: 8, display: 'inline-flex', alignItems: 'center', gap: 6, textDecoration: 'none', padding: '8px 16px', fontSize: 12.5 }}
                href={safeDest}
                target="_blank"
                rel="noopener noreferrer sponsored"
                onClick={() => { void recordAdClick(ad.id, displayId) }}
              >
                {CTA_LABELS[ad.cta] ?? 'Learn more'} <ExternalLink size={13}/>
              </a>
            )}
          </div>
        </div>
      </div>

      {controlsOpen && (
        <AdExitSheet
          ad={ad}
          displayId={displayId}
          placement="reels"
          onClose={() => setControlsOpen(false)}
          onExited={(exitClass, brandId) => {
            setControlsOpen(false)
            onHide()
            if (exitClass === 'hide_brand' && brandId) onMuteBrand?.(brandId)
          }}
          onOpenBrand={onOpenBrand}
          flash={flash}
        />
      )}
    </div>
  )
}
