/**
 * Centralized Instagram-style video playback coordinator for CAMPUS.
 *
 * Guarantees:
 * - At most ONE active video plays at any time across Feed & Reels.
 * - Shared IntersectionObserver + rAF-throttled scroll evaluation with
 *   tall-portrait-safe visibility thresholds (play >= 0.60, pause < 0.20).
 * - Strict async play() version-token cancellation (prevents stale promises
 *   from resuming background videos or fighting AbortError/NotAllowedError).
 * - Manual pause override (remembers explicit user pause until scrolling away).
 * - Shared session mute state (starts muted for mobile WebView autoplay).
 * - Automatic pause/re-evaluate on app background, tab switch, and modal overlays.
 */

import { onAppPause, onAppResume } from '../platform/lifecycle'
import { isDataSaverEnabled } from './appPreferences'

export type PlaybackSurface = 'feed' | 'reels'
export type PreloadTier = 'none' | 'metadata' | 'auto'
export type ScrollDirection = 'down' | 'up'

export type AdaptivePreloadBudget = {
  maxAutoUpcoming: number
  maxMetadataUpcoming: number
  constrained: boolean
}

export type PreloadCandidate = {
  id: string
  elCenter: number
  order: number
}

export type RectLike = {
  top: number
  bottom: number
  height: number
}

export type VisibilityCandidate = {
  id: string
  mediaKey: string
  visibility: number
  centerDistance: number
  order: number
}

export const AUTOPLAY_START_THRESHOLD = 0.60
export const AUTOPLAY_STOP_THRESHOLD = 0.20
export const OFFSCREEN_RESET_THRESHOLD = 0.08

/**
 * Compute visible ratio for both standard 16:9/1:1 videos and tall portrait
 * videos whose height can exceed the usable mobile viewport.
 */
export function computeVideoVisibilityScore(
  rect: RectLike,
  viewport: { top: number; bottom: number; height: number },
): number {
  if (!Number.isFinite(rect.height) || rect.height <= 0 || viewport.height <= 0) return 0
  const visibleTop = Math.max(rect.top, viewport.top)
  const visibleBottom = Math.min(rect.bottom, viewport.bottom)
  const visibleHeight = Math.max(0, visibleBottom - visibleTop)
  if (visibleHeight <= 0) return 0
  const referenceHeight = Math.min(rect.height, viewport.height * 0.85)
  if (referenceHeight <= 0) return 0
  return Math.max(0, Math.min(1, visibleHeight / referenceHeight))
}

/**
 * Select at most ONE winner from visible feed candidates using hysteresis:
 * - New candidates require >= 60% effective visibility.
 * - An already-active candidate retains ownership down to >= 20% unless a
 *   higher-priority candidate crosses >= 60% and beats it clearly.
 */
export function selectWinningFeedVideo(
  candidates: VisibilityCandidate[],
  currentActiveId: string | null,
  manualPausedKeys: ReadonlySet<string>,
): string | null {
  if (!candidates.length) return null

  const current = currentActiveId
    ? candidates.find(c => c.id === currentActiveId && !manualPausedKeys.has(c.mediaKey))
    : undefined
  const currentStillVisible = Boolean(current && current.visibility >= AUTOPLAY_STOP_THRESHOLD)

  const readyToStart = candidates
    .filter(c => !manualPausedKeys.has(c.mediaKey) && c.visibility >= AUTOPLAY_START_THRESHOLD)
    .sort((a, b) => {
      // Small stability bonus keeps current active from flickering on boundary ties.
      const aAdj = a.id === currentActiveId ? a.visibility + 0.05 : a.visibility
      const bAdj = b.id === currentActiveId ? b.visibility + 0.05 : b.visibility
      if (Math.abs(bAdj - aAdj) > 0.08) return bAdj - aAdj
      if (Math.abs(a.centerDistance - b.centerDistance) > 24) return a.centerDistance - b.centerDistance
      return a.order - b.order
    })

  if (readyToStart.length > 0) {
    return readyToStart[0].id
  }

  // If the current active video hasn't dipped below 20%, keep it rather than
  // flashing stop/start while scrolling past edges.
  if (currentStillVisible && current) {
    return current.id
  }

  return null
}

/**
 * Compute adaptive video preloading concurrency bounds from Data Saver,
 * effective connection type, downlink bandwidth, and device memory.
 */
export function getAdaptivePreloadBudget(env?: {
  connection?: { saveData?: boolean; effectiveType?: string; downlink?: number }
  deviceMemory?: number
}): AdaptivePreloadBudget {
  const nav = env ?? (typeof navigator !== 'undefined'
    ? (navigator as Navigator & {
        connection?: { saveData?: boolean; effectiveType?: string; downlink?: number }
        deviceMemory?: number
      })
    : undefined)
  const conn = nav?.connection
  const eff = (conn?.effectiveType ?? '').toLowerCase()
  const lowBandwidth = Boolean(
    isDataSaverEnabled()
    || conn?.saveData
    || eff === 'slow-2g'
    || eff === '2g'
    || (typeof conn?.downlink === 'number' && conn.downlink > 0 && conn.downlink < 1.2),
  )
  const lowMemory = typeof nav?.deviceMemory === 'number' && nav.deviceMemory <= 2

  if (lowBandwidth) {
    return { maxAutoUpcoming: 0, maxMetadataUpcoming: 1, constrained: true }
  }
  if ((eff === '4g' || (typeof conn?.downlink === 'number' && conn.downlink >= 4)) && !lowMemory) {
    return { maxAutoUpcoming: 2, maxMetadataUpcoming: 3, constrained: false }
  }
  return { maxAutoUpcoming: 1, maxMetadataUpcoming: 2, constrained: false }
}

/**
 * Assign bounded preload tiers across feed videos ordered along the user's
 * current scroll direction so upcoming videos buffer actual range bytes ahead
 * of visibility while distant videos stay lightweight.
 */
export function assignFeedPreloadTiers(
  candidates: PreloadCandidate[],
  activeId: string | null,
  scrollDirection: ScrollDirection,
  viewportCenter: number,
  budget: AdaptivePreloadBudget,
): Map<string, PreloadTier> {
  const tiers = new Map<string, PreloadTier>()
  if (!candidates.length) return tiers

  if (activeId) {
    tiers.set(activeId, 'auto')
  }

  const directionalRank = (c: PreloadCandidate): number => {
    if (scrollDirection === 'down') {
      const delta = c.elCenter - viewportCenter
      return delta >= -40 ? Math.max(0, delta) : 4000 + Math.abs(delta)
    }
    const delta = viewportCenter - c.elCenter
    return delta >= -40 ? Math.max(0, delta) : 4000 + Math.abs(delta)
  }

  const upcoming = candidates
    .filter(c => c.id !== activeId)
    .sort((a, b) => {
      const rankDiff = directionalRank(a) - directionalRank(b)
      if (Math.abs(rankDiff) > 8) return rankDiff
      return a.order - b.order
    })

  let autoCount = 0
  let metaCount = 0
  for (const cand of upcoming) {
    if (autoCount < budget.maxAutoUpcoming) {
      tiers.set(cand.id, 'auto')
      autoCount += 1
    } else if (metaCount < budget.maxMetadataUpcoming) {
      tiers.set(cand.id, 'metadata')
      metaCount += 1
    } else {
      tiers.set(cand.id, 'none')
    }
  }
  return tiers
}

export type RegisteredVideo = {
  id: string
  mediaKey: string
  surface: PlaybackSurface
  allowAutoplay: boolean
  getVideo: () => HTMLVideoElement | null
  getContainer: () => HTMLElement | null
  onPlayStateChange?: (playing: boolean) => void
  onAutoplayBlocked?: () => void
  onPromotePreload?: () => void
  onPreloadModeChange?: (tier: PreloadTier) => void
}

const entries = new Map<string, RegisteredVideo>()
const elementToId = new WeakMap<Element, string>()
const latestIntersectionRatio = new Map<string, number>()
const manualPausedKeys = new Set<string>()
const suspendReasons = new Set<string>()
const muteListeners = new Set<(muted: boolean) => void>()
const resumeListeners = new Set<() => void>()

let activeSurface: PlaybackSurface = 'feed'
let activeId: string | null = null
let playbackSeq = 0
let preferredMuted = true
let currentScrollDirection: ScrollDirection = 'down'
let anchorSample: { id: string; top: number } | null = null
const lastAssignedTiers = new Map<string, PreloadTier>()
let observer: IntersectionObserver | null = null
let lifecycleBound = false
let lifecycleCleanups: Array<() => void> = []
let evalRafId: number | null = null
let scrollListenerBound = false
let orderCounter = 0
const registrationOrder = new Map<string, number>()

function emitPlayingState(id: string, playing: boolean): void {
  const entry = entries.get(id)
  if (!entry) return
  try {
    entry.onPlayStateChange?.(playing)
  } catch { /* isolate UI listener failure */ }
}

function setMutedState(next: boolean): void {
  if (preferredMuted === next) return
  preferredMuted = next
  for (const entry of entries.values()) {
    const video = entry.getVideo()
    if (video) video.muted = next
  }
  muteListeners.forEach(fn => {
    try { fn(next) } catch { /* ignore listener errors */ }
  })
}

export function getPreferredVideoMuted(): boolean {
  return preferredMuted
}

export function setPreferredVideoMuted(next: boolean): void {
  setMutedState(next)
}

export function subscribeVideoMuted(listener: (muted: boolean) => void): () => void {
  muteListeners.add(listener)
  return () => { muteListeners.delete(listener) }
}

export function subscribePlaybackResume(listener: () => void): () => void {
  resumeListeners.add(listener)
  return () => { resumeListeners.delete(listener) }
}

function pauseEntryImmediate(entry: RegisteredVideo): void {
  const video = entry.getVideo()
  if (video && !video.paused) {
    try { video.pause() } catch { /* ignore */ }
  }
  emitPlayingState(entry.id, false)
}

function pauseAllExcept(keepId: string | null): void {
  for (const entry of entries.values()) {
    if (entry.id !== keepId) {
      pauseEntryImmediate(entry)
    }
  }
}

async function startPlayback(entry: RegisteredVideo, isAutoplay: boolean): Promise<void> {
  const video = entry.getVideo()
  if (!video) return
  if (suspendReasons.size > 0) {
    pauseEntryImmediate(entry)
    return
  }
  if (entry.surface !== activeSurface) {
    pauseEntryImmediate(entry)
    return
  }

  const mySeq = ++playbackSeq
  const targetId = entry.id
  activeId = targetId
  pauseAllExcept(targetId)
  entry.onPromotePreload?.()

  if (!video.paused) {
    emitPlayingState(targetId, true)
    return
  }

  video.playsInline = true
  video.muted = preferredMuted

  const tryPlay = async (): Promise<void> => {
    const playResult = video.play()
    if (playResult && typeof playResult.then === 'function') {
      await playResult
    }
  }

  try {
    await tryPlay()
    // Guard against async scroll/unmount/suspension races while play() was pending.
    if (
      playbackSeq !== mySeq
      || activeId !== targetId
      || !entries.has(targetId)
      || suspendReasons.size > 0
      || entry.surface !== activeSurface
      || (isAutoplay && manualPausedKeys.has(entry.mediaKey))
    ) {
      if (!video.paused) {
        try { video.pause() } catch { /* ignore */ }
      }
      emitPlayingState(targetId, false)
      return
    }
    emitPlayingState(targetId, true)
  } catch (err) {
    const name = err instanceof Error ? err.name : ''
    if (name === 'AbortError') {
      // Expected whenever scroll/unmount cancels a pending play() call.
      if (playbackSeq !== mySeq || activeId !== targetId) {
        if (!video.paused) {
          try { video.pause() } catch { /* ignore */ }
        }
        emitPlayingState(targetId, false)
      } else {
        emitPlayingState(targetId, !video.paused)
      }
      return
    }

    if (name === 'NotAllowedError' && !video.muted) {
      // Browser prevented unmuted autoplay: fall back cleanly to muted playback once.
      video.muted = true
      setMutedState(true)
      try {
        await tryPlay()
        if (
          playbackSeq !== mySeq
          || activeId !== targetId
          || !entries.has(targetId)
          || suspendReasons.size > 0
          || manualPausedKeys.has(entry.mediaKey)
        ) {
          if (!video.paused) {
            try { video.pause() } catch { /* ignore */ }
          }
          emitPlayingState(targetId, false)
          return
        }
        emitPlayingState(targetId, true)
        return
      } catch { /* fall through to blocked state */ }
    }

    if (activeId === targetId) activeId = null
    emitPlayingState(targetId, false)
    entry.onAutoplayBlocked?.()
  }
}

function getUsableViewport(): { top: number; bottom: number; height: number } {
  if (typeof window === 'undefined') return { top: 0, bottom: 0, height: 0 }
  const fullHeight = window.innerHeight || document.documentElement?.clientHeight || 0
  // Reserve narrow mobile top bar + bottom dock margins roughly when measuring center/bounds.
  const isPhone = fullHeight > 0 && (window.innerWidth || 0) <= 650
  const top = isPhone ? 48 : 0
  const bottom = isPhone ? Math.max(top + 100, fullHeight - 72) : fullHeight
  return { top, bottom, height: Math.max(1, bottom - top) }
}

export function evaluateFeedPlayback(): void {
  if (activeSurface !== 'feed' || suspendReasons.size > 0) return

  const viewport = getUsableViewport()
  if (viewport.height <= 0) return
  const vpCenter = viewport.top + viewport.height / 2

  const candidates: VisibilityCandidate[] = []
  const preloadCandidates: PreloadCandidate[] = []

  // Detect true scroll direction from stable mounted container drift across frames.
  let anchorUpdated = false
  if (anchorSample) {
    const tracked = entries.get(anchorSample.id)
    const trackedEl = tracked ? (tracked.getContainer() ?? tracked.getVideo()) : null
    if (trackedEl && typeof trackedEl.getBoundingClientRect === 'function') {
      const nextTop = trackedEl.getBoundingClientRect().top
      const dy = nextTop - anchorSample.top
      if (Math.abs(dy) >= 6) {
        currentScrollDirection = dy < 0 ? 'down' : 'up'
        anchorSample = { id: anchorSample.id, top: nextTop }
      }
      anchorUpdated = true
    }
  }

  for (const entry of entries.values()) {
    if (entry.surface !== 'feed') continue
    const el = entry.getContainer() ?? entry.getVideo()
    if (!el || typeof el.getBoundingClientRect !== 'function') {
      const fallbackRatio = latestIntersectionRatio.get(entry.id) ?? 0
      if (fallbackRatio < OFFSCREEN_RESET_THRESHOLD) manualPausedKeys.delete(entry.mediaKey)
      continue
    }
    const rect = el.getBoundingClientRect()
    if (!anchorUpdated && rect.height > 0) {
      anchorSample = { id: entry.id, top: rect.top }
      anchorUpdated = true
    }
    const elCenter = rect.top + rect.height / 2
    preloadCandidates.push({
      id: entry.id,
      elCenter,
      order: registrationOrder.get(entry.id) ?? 0,
    })

    if (!entry.allowAutoplay) continue
    const visibility = rect.height > 0
      ? computeVideoVisibilityScore(rect, viewport)
      : (latestIntersectionRatio.get(entry.id) ?? 0)

    if (visibility < OFFSCREEN_RESET_THRESHOLD) {
      // Scrolling well past a manually paused video re-enables autoplay when revisited.
      manualPausedKeys.delete(entry.mediaKey)
    }

    if (visibility <= 0) continue

    candidates.push({
      id: entry.id,
      mediaKey: entry.mediaKey,
      visibility,
      centerDistance: Math.abs(elCenter - vpCenter),
      order: registrationOrder.get(entry.id) ?? 0,
    })
  }

  const winnerId = isDataSaverEnabled()
    ? null
    : selectWinningFeedVideo(candidates, activeId, manualPausedKeys)
  const tiers = assignFeedPreloadTiers(
    preloadCandidates,
    winnerId,
    currentScrollDirection,
    vpCenter,
    getAdaptivePreloadBudget(),
  )
  for (const cand of preloadCandidates) {
    const nextTier = tiers.get(cand.id) ?? 'none'
    if (lastAssignedTiers.get(cand.id) !== nextTier) {
      lastAssignedTiers.set(cand.id, nextTier)
      entries.get(cand.id)?.onPreloadModeChange?.(nextTier)
    }
  }

  if (!winnerId) {
    if (activeId && entries.get(activeId)?.surface === 'feed') {
      playbackSeq += 1
      const current = entries.get(activeId)
      activeId = null
      if (current) pauseEntryImmediate(current)
    }
    return
  }

  const winner = entries.get(winnerId)
  if (!winner) return
  const winnerVideo = winner.getVideo()
  if (winnerVideo?.ended) return
  if (activeId === winnerId && winnerVideo && !winnerVideo.paused) {
    return
  }
  void startPlayback(winner, true)
}

function scheduleEvaluateFeed(): void {
  if (activeSurface !== 'feed' || suspendReasons.size > 0) return
  if (typeof window === 'undefined') return
  if (evalRafId !== null) return
  if (typeof window.requestAnimationFrame === 'function') {
    evalRafId = window.requestAnimationFrame(() => {
      evalRafId = null
      evaluateFeedPlayback()
    })
  } else {
    evalRafId = window.setTimeout(() => {
      evalRafId = null
      evaluateFeedPlayback()
    }, 16)
  }
}

function ensureObserver(): IntersectionObserver | null {
  if (observer || typeof IntersectionObserver === 'undefined') return observer
  observer = new IntersectionObserver(
    ioEntries => {
      for (const io of ioEntries) {
        const id = elementToId.get(io.target)
        if (!id) continue
        latestIntersectionRatio.set(id, io.isIntersecting ? io.intersectionRatio : 0)
      }
      scheduleEvaluateFeed()
    },
    {
      root: null,
      threshold: [0, 0.1, 0.2, 0.35, 0.5, 0.6, 0.75, 0.9, 1],
    },
  )
  return observer
}

function bindGlobalListeners(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if (!lifecycleBound) {
    lifecycleBound = true
    const offPause = onAppPause(() => setPlaybackSuspended('app-background', true))
    const offResume = onAppResume(() => setPlaybackSuspended('app-background', false))
    const onVis = () => {
      if (document.hidden) setPlaybackSuspended('tab-hidden', true)
      else setPlaybackSuspended('tab-hidden', false)
    }
    const onPageHide = () => setPlaybackSuspended('app-background', true)
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('pagehide', onPageHide)
    lifecycleCleanups.push(
      offPause,
      offResume,
      () => document.removeEventListener('visibilitychange', onVis),
      () => window.removeEventListener('pagehide', onPageHide),
    )
  }
  if (!scrollListenerBound) {
    scrollListenerBound = true
    const onScrollOrResize = () => scheduleEvaluateFeed()
    window.addEventListener('scroll', onScrollOrResize, { passive: true, capture: true })
    window.addEventListener('resize', onScrollOrResize, { passive: true })
    lifecycleCleanups.push(
      () => window.removeEventListener('scroll', onScrollOrResize, true),
      () => window.removeEventListener('resize', onScrollOrResize),
    )
  }
}

function cleanupIfIdle(): void {
  if (entries.size > 0) return
  if (observer) {
    observer.disconnect()
    observer = null
  }
  if (evalRafId !== null && typeof window !== 'undefined') {
    if (typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(evalRafId)
    } else if (typeof window.clearTimeout === 'function') {
      window.clearTimeout(evalRafId)
    }
    evalRafId = null
  }
  for (const off of lifecycleCleanups) off()
  lifecycleCleanups = []
  lifecycleBound = false
  scrollListenerBound = false
}

export function registerManagedVideo(entry: RegisteredVideo): () => void {
  entries.set(entry.id, entry)
  if (!registrationOrder.has(entry.id)) {
    registrationOrder.set(entry.id, ++orderCounter)
  }
  bindGlobalListeners()

  let observedEl: HTMLElement | null = null
  if (entry.surface === 'feed') {
    observedEl = entry.getContainer() ?? entry.getVideo()
    const io = ensureObserver()
    if (io && observedEl) {
      elementToId.set(observedEl, entry.id)
      io.observe(observedEl)
    }
    scheduleEvaluateFeed()
  }

  return () => {
    entries.delete(entry.id)
    latestIntersectionRatio.delete(entry.id)
    registrationOrder.delete(entry.id)
    lastAssignedTiers.delete(entry.id)
    if (anchorSample?.id === entry.id) anchorSample = null
    if (observedEl && observer) {
      observer.unobserve(observedEl)
      elementToId.delete(observedEl)
    }
    if (activeId === entry.id) {
      playbackSeq += 1
      activeId = null
    }
    const video = entry.getVideo()
    if (video && !video.paused) {
      try { video.pause() } catch { /* ignore */ }
    }
    cleanupIfIdle()
    if (entries.size > 0 && entry.surface === 'feed') {
      scheduleEvaluateFeed()
    }
  }
}

export function setPlaybackSurface(surface: PlaybackSurface): void {
  if (activeSurface === surface) return
  activeSurface = surface
  playbackSeq += 1
  if (activeId) {
    const prev = entries.get(activeId)
    activeId = null
    if (prev) pauseEntryImmediate(prev)
  }
  pauseAllExcept(null)
  if (surface === 'feed') {
    scheduleEvaluateFeed()
  }
}

export function setPlaybackSuspended(reason: string, suspended: boolean): void {
  const prevBlocked = suspendReasons.size > 0
  if (suspended) suspendReasons.add(reason)
  else suspendReasons.delete(reason)
  const nextBlocked = suspendReasons.size > 0

  if (nextBlocked && !prevBlocked) {
    playbackSeq += 1
    activeId = null
    pauseAllExcept(null)
  } else if (!nextBlocked && prevBlocked) {
    if (activeSurface === 'feed') {
      scheduleEvaluateFeed()
    } else {
      resumeListeners.forEach(fn => {
        try { fn() } catch { /* ignore listener error */ }
      })
    }
  }
}

export function isPlaybackSuspended(): boolean {
  return suspendReasons.size > 0
}

/**
 * User explicitly tapped play/pause on a Feed or Reels player.
 * Manual pauses block observer-driven auto-resume until scrolling away.
 */
export function toggleUserPlayback(id: string): void {
  const entry = entries.get(id)
  if (!entry) return
  const video = entry.getVideo()
  if (!video) return

  if (!video.paused) {
    manualPausedKeys.add(entry.mediaKey)
    playbackSeq += 1
    if (activeId === id) activeId = null
    pauseEntryImmediate(entry)
    return
  }

  manualPausedKeys.delete(entry.mediaKey)
  activeSurface = entry.surface
  void startPlayback(entry, false)
}

/** Explicitly activate a single Reels slide (or pause when `shouldPlay` is false). */
export function coordinateReelsSlidePlayback(
  id: string,
  shouldPlay: boolean,
  isManualPaused: boolean,
): void {
  const entry = entries.get(id)
  if (!entry) return
  if (isManualPaused) manualPausedKeys.add(entry.mediaKey)

  if (!shouldPlay || isManualPaused || suspendReasons.size > 0) {
    if (activeId === id) {
      playbackSeq += 1
      activeId = null
    }
    pauseEntryImmediate(entry)
    return
  }

  activeSurface = 'reels'
  void startPlayback(entry, true)
}

export function clearManualPauseForKey(mediaKey: string): void {
  manualPausedKeys.delete(mediaKey)
}

export function isManualPausedForKey(mediaKey: string): boolean {
  return manualPausedKeys.has(mediaKey)
}

export function getActivePlaybackId(): string | null {
  return activeId
}

export function getScrollDirection(): ScrollDirection {
  return currentScrollDirection
}

export function resetPlaybackManagerForTest(): void {
  for (const entry of entries.values()) {
    pauseEntryImmediate(entry)
  }
  entries.clear()
  latestIntersectionRatio.clear()
  manualPausedKeys.clear()
  suspendReasons.clear()
  muteListeners.clear()
  resumeListeners.clear()
  registrationOrder.clear()
  lastAssignedTiers.clear()
  anchorSample = null
  currentScrollDirection = 'down'
  activeSurface = 'feed'
  activeId = null
  playbackSeq = 0
  preferredMuted = true
  cleanupIfIdle()
}
