import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clearSignedMediaSession,
  enqueueSignedMedia,
  peekSignedMediaUrl,
  peekUpstreamSignedMediaUrl,
  setExternalMediaSignerForTest,
} from './signedMedia'
import { computeTargetVideoDims } from './media'
import { clearFeedPrefetchStateForTest, prefetchReelsWindow } from './feedPrefetcher'
import type { CampusPost } from '../types'
import {
  assignFeedPreloadTiers,
  computeVideoVisibilityScore,
  coordinateReelsSlidePlayback,
  evaluateFeedPlayback,
  getActivePlaybackId,
  getAdaptivePreloadBudget,
  getPreferredVideoMuted,
  getScrollDirection,
  isManualPausedForKey,
  registerManagedVideo,
  resetPlaybackManagerForTest,
  selectWinningFeedVideo,
  setPlaybackSurface,
  setPlaybackSuspended,
  setPreferredVideoMuted,
  toggleUserPlayback,
} from './videoPlaybackManager'

function createMockWindow() {
  return {
    innerWidth: 390,
    innerHeight: 844,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve()
  }
}

function createDeferred() {
  let resolve!: () => void
  let reject!: (err: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function mockVideoAndBox(initialRect: { top: number; bottom: number; height: number }) {
  let rect = { ...initialRect }
  let nextPlayDeferred: ReturnType<typeof createDeferred> | null = null
  let nextPlayError: Error | null = null
  const states = { paused: true, muted: true, playsInline: false, ended: false, playCalls: 0, pauseCalls: 0 }

  const video = {
    get paused() { return states.paused },
    set paused(v: boolean) { states.paused = v },
    get muted() { return states.muted },
    set muted(v: boolean) { states.muted = v },
    get playsInline() { return states.playsInline },
    set playsInline(v: boolean) { states.playsInline = v },
    get ended() { return states.ended },
    play() {
      states.playCalls += 1
      if (nextPlayError) {
        const err = nextPlayError
        nextPlayError = null
        return Promise.reject(err)
      }
      if (nextPlayDeferred) {
        const d = nextPlayDeferred
        nextPlayDeferred = null
        return d.promise.then(() => { states.paused = false })
      }
      states.paused = false
      return Promise.resolve()
    },
    pause() {
      states.pauseCalls += 1
      states.paused = true
    },
  } as unknown as HTMLVideoElement

  const box = {
    getBoundingClientRect: () => ({
      top: rect.top,
      bottom: rect.bottom,
      height: rect.height,
      left: 0,
      right: 390,
      width: 390,
    }),
  } as unknown as HTMLElement

  return {
    video,
    box,
    states,
    setRect(next: { top: number; bottom: number; height: number }) { rect = { ...next } },
    deferNextPlay() {
      nextPlayDeferred = createDeferred()
      return nextPlayDeferred
    },
    rejectNextPlay(err: Error) {
      nextPlayError = err
    },
  }
}

test('computeVideoVisibilityScore supports tall portrait videos exceeding viewport height', () => {
  // 760px tall portrait video on a 640px usable mobile viewport: 460px visible should pass 0.60.
  const score = computeVideoVisibilityScore(
    { top: 100, bottom: 860, height: 760 },
    { top: 48, bottom: 688, height: 640 },
  )
  assert.ok(score >= 0.60, `Expected tall portrait video score >= 0.60, got ${score}`)
})

test('selectWinningFeedVideo enforces hysteresis and picks single closest winner', () => {
  const paused = new Set<string>()
  const cands = [
    { id: 'feed:a', mediaKey: 'a', visibility: 0.35, centerDistance: 180, order: 1 },
    { id: 'feed:b', mediaKey: 'b', visibility: 0.45, centerDistance: 120, order: 2 },
  ]
  // Neither reaches 0.60 -> keep active video A (above 0.20 stop threshold).
  assert.equal(selectWinningFeedVideo(cands, 'feed:a', paused), 'feed:a')
  // Once B crosses 0.60 -> B wins cleanly.
  const candsB = [
    { id: 'feed:a', mediaKey: 'a', visibility: 0.30, centerDistance: 210, order: 1 },
    { id: 'feed:b', mediaKey: 'b', visibility: 0.85, centerDistance: 10, order: 2 },
  ]
  assert.equal(selectWinningFeedVideo(candsB, 'feed:a', paused), 'feed:b')
})

test('rapid scroll async race cancels stale play() promise so background video cannot play', async () => {
  resetPlaybackManagerForTest()
  ;(globalThis as { window?: unknown }).window = createMockWindow()
  try {
    const a = mockVideoAndBox({ top: 120, bottom: 340, height: 220 })
    const b = mockVideoAndBox({ top: 900, bottom: 1120, height: 220 })
    let aPlaying = false
    let bPlaying = false

    const pendingA = a.deferNextPlay()
    const unregA = registerManagedVideo({
      id: 'feed:p1:r1',
      mediaKey: 'p1',
      surface: 'feed',
      allowAutoplay: true,
      getVideo: () => a.video,
      getContainer: () => a.box,
      onPlayStateChange: p => { aPlaying = p },
    })
    const unregB = registerManagedVideo({
      id: 'feed:p2:r2',
      mediaKey: 'p2',
      surface: 'feed',
      allowAutoplay: true,
      getVideo: () => b.video,
      getContainer: () => b.box,
      onPlayStateChange: p => { bPlaying = p },
    })

    evaluateFeedPlayback()
    assert.equal(getActivePlaybackId(), 'feed:p1:r1')

    // Scroll fast: A leaves, B enters center BEFORE A's play() promise settles.
    a.setRect({ top: -250, bottom: -30, height: 220 })
    b.setRect({ top: 150, bottom: 370, height: 220 })
    evaluateFeedPlayback()
    assert.equal(getActivePlaybackId(), 'feed:p2:r2')

    // Now resolve A's stale play() promise — A must pause immediately and not play behind B.
    pendingA.resolve()
    await flushMicrotasks()
    assert.equal(a.states.paused, true)
    assert.equal(aPlaying, false)
    assert.equal(b.states.paused, false)
    assert.equal(bPlaying, true)

    unregA()
    unregB()
  } finally {
    delete (globalThis as { window?: unknown }).window
  }
})

test('NotAllowedError unmuted falls back cleanly to muted; rejected muted surfaces manual play state', async () => {
  resetPlaybackManagerForTest()
  ;(globalThis as { window?: unknown }).window = createMockWindow()
  try {
    setPreferredVideoMuted(false)
    const a = mockVideoAndBox({ top: 120, bottom: 340, height: 220 })
    const err = new Error('NotAllowedError')
    err.name = 'NotAllowedError'
    a.rejectNextPlay(err)
    let playing = false
    const unreg = registerManagedVideo({
      id: 'feed:p1:r1',
      mediaKey: 'p1',
      surface: 'feed',
      allowAutoplay: true,
      getVideo: () => a.video,
      getContainer: () => a.box,
      onPlayStateChange: p => { playing = p },
    })

    evaluateFeedPlayback()
    await flushMicrotasks()
    // Should retry muted automatically and play cleanly.
    assert.equal(getPreferredVideoMuted(), true)
    assert.equal(a.states.muted, true)
    assert.equal(a.states.paused, false)
    assert.equal(playing, true)
    unreg()
  } finally {
    delete (globalThis as { window?: unknown }).window
  }
})

test('manual pause overrides observer autoplay until user scrolls away and returns', async () => {
  resetPlaybackManagerForTest()
  ;(globalThis as { window?: unknown }).window = createMockWindow()
  try {
    const a = mockVideoAndBox({ top: 150, bottom: 370, height: 220 })
    const unreg = registerManagedVideo({
      id: 'feed:p1:r1',
      mediaKey: 'p1',
      surface: 'feed',
      allowAutoplay: true,
      getVideo: () => a.video,
      getContainer: () => a.box,
    })

    evaluateFeedPlayback()
    await Promise.resolve()
    assert.equal(a.states.paused, false)

    // User manually pauses while still in view.
    toggleUserPlayback('feed:p1:r1')
    assert.equal(a.states.paused, true)
    assert.equal(isManualPausedForKey('p1'), true)

    // Repeated observer/scroll evaluations while visible must NOT auto-resume.
    evaluateFeedPlayback()
    await Promise.resolve()
    assert.equal(a.states.paused, true)

    // User scrolls completely offscreen -> clears manual pause flag -> scrolling back resumes.
    a.setRect({ top: 980, bottom: 1200, height: 220 })
    evaluateFeedPlayback()
    assert.equal(isManualPausedForKey('p1'), false)

    a.setRect({ top: 150, bottom: 370, height: 220 })
    evaluateFeedPlayback()
    await Promise.resolve()
    assert.equal(a.states.paused, false)

    unreg()
  } finally {
    delete (globalThis as { window?: unknown }).window
  }
})

test('Feed and Reels surfaces stay mutually exclusive and background suspension pauses active playback', async () => {
  resetPlaybackManagerForTest()
  ;(globalThis as { window?: unknown }).window = createMockWindow()
  try {
    const feedV = mockVideoAndBox({ top: 150, bottom: 370, height: 220 })
    const reelV = mockVideoAndBox({ top: 0, bottom: 800, height: 800 })
    const unregFeed = registerManagedVideo({
      id: 'feed:f1:1',
      mediaKey: 'f1',
      surface: 'feed',
      allowAutoplay: true,
      getVideo: () => feedV.video,
      getContainer: () => feedV.box,
    })
    evaluateFeedPlayback()
    await Promise.resolve()
    assert.equal(feedV.states.paused, false)

    // Entering Reels immediately pauses active Feed video.
    setPlaybackSurface('reels')
    assert.equal(feedV.states.paused, true)

    const unregReel = registerManagedVideo({
      id: 'reels:r1:1',
      mediaKey: 'r1',
      surface: 'reels',
      allowAutoplay: true,
      getVideo: () => reelV.video,
      getContainer: () => reelV.box,
    })
    coordinateReelsSlidePlayback('reels:r1:1', true, false)
    await Promise.resolve()
    assert.equal(reelV.states.paused, false)

    // App goes to background -> active video pauses immediately.
    setPlaybackSuspended('app-background', true)
    assert.equal(reelV.states.paused, true)

    unregReel()
    unregFeed()
  } finally {
    delete (globalThis as { window?: unknown }).window
  }
})

test('getAdaptivePreloadBudget scales preload tiers cleanly across Data Saver, 3G, and fast 4G', () => {
  const saveData = getAdaptivePreloadBudget({ connection: { saveData: true, effectiveType: '4g', downlink: 10 }, deviceMemory: 8 })
  assert.deepEqual(saveData, { maxAutoUpcoming: 0, maxMetadataUpcoming: 1, constrained: true })

  const twoG = getAdaptivePreloadBudget({ connection: { saveData: false, effectiveType: '2g', downlink: 0.4 }, deviceMemory: 4 })
  assert.deepEqual(twoG, { maxAutoUpcoming: 0, maxMetadataUpcoming: 1, constrained: true })

  const threeG = getAdaptivePreloadBudget({ connection: { saveData: false, effectiveType: '3g', downlink: 1.8 }, deviceMemory: 4 })
  assert.deepEqual(threeG, { maxAutoUpcoming: 1, maxMetadataUpcoming: 2, constrained: false })

  const fast4g = getAdaptivePreloadBudget({ connection: { saveData: false, effectiveType: '4g', downlink: 12 }, deviceMemory: 8 })
  assert.deepEqual(fast4g, { maxAutoUpcoming: 2, maxMetadataUpcoming: 3, constrained: false })
})

test('assignFeedPreloadTiers & scroll direction prepare upcoming videos before viewport arrival', async () => {
  const candidates = [
    { id: 'v0', elCenter: -200, order: 0 },
    { id: 'v1', elCenter: 420, order: 1 },
    { id: 'v2', elCenter: 900, order: 2 },
    { id: 'v3', elCenter: 1400, order: 3 },
    { id: 'v4', elCenter: 1900, order: 4 },
  ]
  const tiersDown = assignFeedPreloadTiers(
    candidates,
    'v1',
    'down',
    420,
    { maxAutoUpcoming: 1, maxMetadataUpcoming: 2, constrained: false },
  )
  assert.equal(tiersDown.get('v1'), 'auto')     // active
  assert.equal(tiersDown.get('v2'), 'auto')     // next upcoming downward -> preloads data
  assert.equal(tiersDown.get('v3'), 'metadata') // distant upcoming
  assert.equal(tiersDown.get('v4'), 'metadata')
  assert.equal(tiersDown.get('v0'), 'none')     // already passed upward -> deprioritized

  // When scrolling upward, v0 becomes the upcoming candidate instead of v2.
  const tiersUp = assignFeedPreloadTiers(
    candidates,
    'v1',
    'up',
    420,
    { maxAutoUpcoming: 1, maxMetadataUpcoming: 1, constrained: false },
  )
  assert.equal(tiersUp.get('v1'), 'auto')
  assert.equal(tiersUp.get('v0'), 'auto')
  assert.equal(tiersUp.get('v2'), 'metadata')

  // Live direction detection across consecutive feed evaluations updates preload tiers on mounted entries.
  resetPlaybackManagerForTest()
  ;(globalThis as { window?: unknown }).window = createMockWindow()
  try {
    const p1 = mockVideoAndBox({ top: 150, bottom: 370, height: 220 })
    const p2 = mockVideoAndBox({ top: 680, bottom: 900, height: 220 })
    let p2Tier = 'none'
    const un1 = registerManagedVideo({
      id: 'feed:p1:1',
      mediaKey: 'p1',
      surface: 'feed',
      allowAutoplay: true,
      getVideo: () => p1.video,
      getContainer: () => p1.box,
    })
    const un2 = registerManagedVideo({
      id: 'feed:p2:2',
      mediaKey: 'p2',
      surface: 'feed',
      allowAutoplay: true,
      getVideo: () => p2.video,
      getContainer: () => p2.box,
      onPreloadModeChange: t => { p2Tier = t },
    })

    evaluateFeedPlayback()
    p1.setRect({ top: 100, bottom: 320, height: 220 })
    p2.setRect({ top: 630, bottom: 850, height: 220 })
    evaluateFeedPlayback()
    await flushMicrotasks()
    assert.equal(getScrollDirection(), 'down')
    assert.equal(p2Tier, 'auto')
    un1()
    un2()
  } finally {
    delete (globalThis as { window?: unknown }).window
  }
})

test('prefetchReelsWindow pre-signs upcoming Reels ahead along swipe direction and honors session reset', async () => {
  clearSignedMediaSession()
  clearFeedPrefetchStateForTest()
  const signedCalls: string[] = []
  setExternalMediaSignerForTest(async (source, opts) => {
    const pid = typeof opts === 'string' ? opts : opts?.postId
    signedCalls.push(`${pid ?? ''}:${source}`)
    return { url: `${source}?sig=warm`, expiresIn: 900 }
  })
  try {
    const uid = '11111111-1111-4111-8111-111111111111'
    const mkReel = (idx: number): CampusPost => ({
      id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${idx}`,
      authorId: uid,
      author: `Creator ${idx}`,
      initials: `C${idx}`,
      handle: `@c${idx}`,
      college: 'COEP',
      time: '1m',
      body: `Reel ${idx}`,
      kind: 'reel',
      likes: 0,
      comments: 0,
      reposts: 0,
      liked: false,
      reposted: false,
      media: [`https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/public/${uid}/r${idx}.mp4`],
      thumbnailUrl: `https://ik.imagekit.io/campus_test/campus/restricted/thumbs/${uid}/t${idx}.webp`,
    })
    const reels = [mkReel(0), mkReel(1), mkReel(2), mkReel(3)]

    prefetchReelsWindow(reels, 0, true, 1)
    await new Promise(r => setTimeout(r, 25))

    // Slide 0 and upcoming slide +1/+2 are pre-signed ahead of swipe
    assert.ok(peekSignedMediaUrl(reels[0].media![0])?.endsWith('?sig=warm'))
    assert.ok(peekSignedMediaUrl(reels[1].media![0])?.endsWith('?sig=warm'))
    assert.ok(peekSignedMediaUrl(reels[1].thumbnailUrl)?.endsWith('?sig=warm'))
    assert.ok(signedCalls.length >= 4)

    clearSignedMediaSession()
    assert.equal(peekSignedMediaUrl(reels[0].media![0]), null)
  } finally {
    setExternalMediaSignerForTest(undefined)
    clearFeedPrefetchStateForTest()
    clearSignedMediaSession()
  }
})

test('computeTargetVideoDims preserves crisp 720p HD on portrait 9:16 and native CampusVideoCache excludes chat media', async () => {
  // Portrait 1080x1920 scales cleanly to 720x1280 (NOT 404x720)
  assert.deepEqual(computeTargetVideoDims(1080, 1920), { width: 720, height: 1280 })
  // Landscape 1920x1080 scales cleanly to 1280x720
  assert.deepEqual(computeTargetVideoDims(1920, 1080), { width: 1280, height: 720 })
  // Smaller clips keep original dimensions cleanly without upscaling
  assert.deepEqual(computeTargetVideoDims(540, 960), { width: 540, height: 960 })

  clearSignedMediaSession()
  const registrations: string[] = []
  let cleared = 0
  ;(globalThis as { window?: unknown }).window = {
    CampusVideoCache: {
      register: (u: string, k: string) => {
        registrations.push(`${k}=>${u}`)
        return 'https://localhost/__campus_video_stream/tok123'
      },
      clear: () => { cleared += 1 },
    },
  }
  setExternalMediaSignerForTest(async source => ({ url: `${source}?X-Amz-Signature=ok`, expiresIn: 900 }))
  try {
    const uid = '11111111-1111-4111-8111-111111111111'
    const postB2 = `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/public/${uid}/reel.mp4`
    const chatB2 = `https://s3.us-west-004.backblazeb2.com/campus-reels-private/chat/${uid}/dm.mp4`

    await enqueueSignedMedia(postB2, 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001')
    assert.equal(peekSignedMediaUrl(postB2), 'https://localhost/__campus_video_stream/tok123')
    assert.equal(peekUpstreamSignedMediaUrl(postB2), `${postB2}?X-Amz-Signature=ok`)
    assert.equal(registrations.length, 1)

    // Chat media NEVER passes through native disk SimpleCache proxy
    await enqueueSignedMedia(chatB2)
    assert.equal(peekSignedMediaUrl(chatB2), `${chatB2}?X-Amz-Signature=ok`)
    assert.equal(registrations.length, 1)

    clearSignedMediaSession()
    assert.equal(cleared, 1)
  } finally {
    delete (globalThis as { window?: unknown }).window
    setExternalMediaSignerForTest(undefined)
    clearSignedMediaSession()
  }
})
