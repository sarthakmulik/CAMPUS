import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  canonicalMediaKey,
  clampFeedAspectRatio,
  defaultAspectRatioForPost,
  extractDimensionsFromUrl,
  getCachedMediaDims,
  isLandscape16x9,
  isPortrait9x16,
  recordMediaDims,
  resetMediaDimsCacheForTest,
  subscribeMediaDims,
} from './mediaAspect'

test('canonicalMediaKey strips ephemeral query params & hashes for signed URL reuse', () => {
  const signed1 = 'https://ik.imagekit.io/demo/campus/restricted/posts/u1/post-1.jpg?ik-s=abc&ik-t=100'
  const signed2 = 'https://ik.imagekit.io/demo/campus/restricted/posts/u1/post-1.jpg?ik-s=xyz&ik-t=999#frame'
  assert.equal(canonicalMediaKey(signed1), 'https://ik.imagekit.io/demo/campus/restricted/posts/u1/post-1.jpg')
  assert.equal(canonicalMediaKey(signed1), canonicalMediaKey(signed2))
})

test('extractDimensionsFromUrl parses optional dimension suffixes safely', () => {
  const parsed = extractDimensionsFromUrl('https://cdn.example.com/posts/photo-1080x1350.webp?token=1')
  assert.ok(parsed)
  assert.equal(parsed.width, 1080)
  assert.equal(parsed.height, 1350)
  assert.equal(parsed.ratio, 0.8)
  assert.equal(extractDimensionsFromUrl('https://cdn.example.com/posts/plain-uuid.jpg'), null)
})

test('clampFeedAspectRatio prevents extreme tall slivers and ultra-wide strips', () => {
  assert.equal(clampFeedAspectRatio(0.25), 0.54)
  assert.equal(clampFeedAspectRatio(4.0), 1.91)
  assert.equal(clampFeedAspectRatio(16 / 9), 1.7778)
  assert.equal(clampFeedAspectRatio(NaN), 0.8)
})

test('recordMediaDims shares dimensions across canonical + thumbnail keys & notifies once', () => {
  resetMediaDimsCacheForTest()
  let notifications = 0
  const unsub = subscribeMediaDims(() => { notifications += 1 })
  try {
    const thumb = 'https://ik.imagekit.io/demo/thumb.jpg?ik-t=1'
    const video = 'https://s3.example.com/b2/reel.mp4?X-Amz-Signature=111'
    const saved = recordMediaDims([thumb, video], 720, 1280)
    assert.ok(saved)
    assert.equal(saved.ratio, 0.5625)
    assert.equal(notifications, 1)

    // Repeat identical dimensions should not trigger extra re-renders.
    recordMediaDims([thumb], 720, 1280)
    assert.equal(notifications, 1)

    // Lookup via refreshed video URL with new query token hits cached aspect ratio immediately.
    const hit = getCachedMediaDims(['https://s3.example.com/b2/reel.mp4?X-Amz-Signature=222'])
    assert.ok(hit)
    assert.equal(hit.width, 720)
    assert.equal(hit.height, 1280)
    assert.equal(hit.ratio, 0.5625)

    // Intrinsic video dimensions (16:9) take precedence over a subsequent square poster probe.
    const videoSaved = recordMediaDims([thumb, video], 1920, 1080, 'video')
    assert.equal(videoSaved?.ratio, 1.7778)
    assert.equal(isLandscape16x9(videoSaved), true)
    const posterRetry = recordMediaDims([thumb, video], 1080, 1080, 'poster')
    assert.equal(posterRetry?.width, 1920)
    assert.equal(posterRetry?.height, 1080)
    assert.equal(isLandscape16x9(getCachedMediaDims([video])), true)
  } finally {
    unsub()
  }
})

test('defaultAspectRatioForPost matches carousels, reels, and photos cleanly', () => {
  assert.equal(defaultAspectRatioForPost('post', 3), 1)
  assert.equal(defaultAspectRatioForPost('reel', 1), 9 / 16)
  assert.equal(defaultAspectRatioForPost('post', 1), 0.8)
})

test('feed CSS & PostCard eliminate 160px collapse and preserve landscape Reels orientation', () => {
  const uiCss = readFileSync(resolve('src/styles.ui4.css'), 'utf8')
  const postCardTsx = readFileSync(resolve('src/components/PostCard.tsx'), 'utf8')
  const reelsTsx = readFileSync(resolve('src/components/ReelsFeed.tsx'), 'utf8')

  assert.doesNotMatch(uiCss, /\.post-media\.media-loading\s*\{[^}]*min-height:\s*160px/s)
  assert.match(uiCss, /\.post-media-box\s*\{[^}]*width:\s*100%/s)
  assert.match(uiCss, /\.reel-slide-video\.landscape\s*\{[^}]*object-fit:\s*contain/s)
  assert.match(postCardTsx, /hasVisibleMedia/)
  assert.match(postCardTsx, /className="post-media-slot"/)
  assert.match(reelsTsx, /landscape-backdrop/)
})

test('isLandscape16x9 matches 16:9 video dimensions strictly and rejects 4:3, 3:4, 1:1, 9:16, and 21:9', () => {
  assert.equal(isLandscape16x9({ width: 1920, height: 1080 }), true)
  assert.equal(isLandscape16x9({ width: 1280, height: 720 }), true)
  assert.equal(isLandscape16x9({ width: 854, height: 480 }), true)
  assert.equal(isLandscape16x9({ width: 848, height: 480 }), true)
  assert.equal(isLandscape16x9({ width: 640, height: 360 }), true)

  assert.equal(isLandscape16x9({ width: 1440, height: 1080 }), false) // 4:3
  assert.equal(isLandscape16x9({ width: 1200, height: 800 }), false)  // 3:2
  assert.equal(isLandscape16x9({ width: 1280, height: 800 }), false)  // 16:10
  assert.equal(isLandscape16x9({ width: 1080, height: 1080 }), false) // 1:1
  assert.equal(isLandscape16x9({ width: 810, height: 1080 }), false)  // 3:4
  assert.equal(isLandscape16x9({ width: 720, height: 1280 }), false)  // 9:16
  assert.equal(isLandscape16x9({ width: 2560, height: 1080 }), false) // 21:9
  assert.equal(isLandscape16x9(null), false)
  assert.equal(isLandscape16x9({ width: 0, height: 0 }), false)
})

test('isPortrait9x16 matches ONLY vertical 9:16 videos and rejects 3:4, 4:5, 1:1, 4:3, and 16:9', () => {
  assert.equal(isPortrait9x16({ width: 720, height: 1280 }), true)
  assert.equal(isPortrait9x16({ width: 1080, height: 1920 }), true)
  assert.equal(isPortrait9x16({ width: 480, height: 854 }), true)
  assert.equal(isPortrait9x16({ width: 608, height: 1080 }), true)

  assert.equal(isPortrait9x16({ width: 810, height: 1080 }), false)  // 3:4
  assert.equal(isPortrait9x16({ width: 1080, height: 1350 }), false) // 4:5
  assert.equal(isPortrait9x16({ width: 1080, height: 1080 }), false) // 1:1
  assert.equal(isPortrait9x16({ width: 1440, height: 1080 }), false) // 4:3
  assert.equal(isPortrait9x16({ width: 1920, height: 1080 }), false) // 16:9
  assert.equal(isPortrait9x16(null), false)
  assert.equal(isPortrait9x16({ width: 0, height: 0 }), false)
})

test('PostCard applies Instagram header-above-video layout ONLY to genuine 9:16 vertical videos', () => {
  const postCardTsx = readFileSync(resolve('src/components/PostCard.tsx'), 'utf8')
  const uiCss = readFileSync(resolve('src/styles.ui4.css'), 'utf8')

  assert.match(postCardTsx, /function PostHeader\(/)
  assert.match(postCardTsx, /function PostMedia\(/)
  assert.match(postCardTsx, /function PostActions\(/)
  assert.match(postCardTsx, /function PostBadges\(/)
  assert.match(postCardTsx, /const isVideo9x16 = isVideoPost && isPortrait9x16\(dims\)/)
  assert.match(postCardTsx, /className="post-card is-video-9x16"/)
  assert.match(uiCss, /\.post-card\.is-video-9x16:not\(\.preview\) \.post-media-slot/)
})
