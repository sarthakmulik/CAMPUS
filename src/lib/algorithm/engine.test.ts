import test from 'node:test'
import assert from 'node:assert/strict'

import type { CampusPost } from '../../types'
import { extractPostFeatures } from './features'
import {
  applyTimeDecay,
  createEmptyModel,
  learnFromSignal,
  mergeExplicitTopics,
} from './userModel'
import {
  DEFAULT_ALGORITHM_WEIGHTS,
  getActiveAlgorithmWeights,
  rankDiscoveryPosts,
  rankForYouFeed,
  rankPeopleSuggestions,
  rankReelsFeed,
  scorePost,
  setActiveAlgorithmWeights,
} from './ranker'
import { isLikelyNetworkError } from '../offlineOutbox'
import {
  buildQueuedSignal,
  checkShouldPromptConsent,
  getQueuedSignalCount,
  hasConsentDecision,
  recordBehavioralSignal,
  saveLocalConsentFallback,
  setTelemetryScope,
} from '../telemetry'

function makePost(overrides: Partial<CampusPost> = {}): CampusPost {
  return {
    id: overrides.id ?? 'p-1',
    author: overrides.author ?? 'Asha',
    handle: overrides.handle ?? 'asha',
    initials: 'A',
    college: overrides.college ?? 'IIT',
    time: 'now',
    kind: overrides.kind ?? 'post',
    createdAt: overrides.createdAt ?? new Date(Date.now() - 2 * 3600_000).toISOString(),
    body: overrides.body ?? 'Anyone sharing DSA placement notes before interviews? #placements #tech',
    likes: overrides.likes ?? 8,
    comments: overrides.comments ?? 3,
    reposts: overrides.reposts ?? 1,
    liked: false,
    reposted: false,
    ...overrides,
  }
}

test('extractPostFeatures classifies topics, hashtags, and format accurately', () => {
  const placementPoll = makePost({
    id: 'poll-1',
    kind: 'poll',
    body: 'Best prep for coding interviews & placements? #dsa #internships',
    poll: {
      postId: 'poll-1',
      multipleChoice: false,
      isOpen: true,
      closesAt: null,
      totalVotes: 20,
      options: [],
    },
  })
  const f = extractPostFeatures(placementPoll)
  assert.equal(f.format, 'poll')
  assert.ok(f.topics.includes('placements'))
  assert.deepEqual(f.hashtags, ['dsa', 'internships'])
  assert.ok(f.engagementQuality > 2)
})

test('user taste model learns asymptotically and never stores anonymous confession authors', () => {
  const t0 = Date.now()
  let model = createEmptyModel(t0)

  model = learnFromSignal(model, {
    signalType: 'save',
    targetId: 'post-tech',
    topics: ['technology', 'placements'],
    hashtags: ['react'],
    authorKey: 'asha',
    anonymous: false,
    format: 'carousel',
  }, t0 + 1000)

  assert.ok((model.topics.technology ?? 0) > 0.35)
  assert.ok((model.authors.asha ?? 0) > 0.35)
  assert.ok(model.formats.carousel > 0.5)

  // Anonymous confession must NEVER write to model.authors
  model = learnFromSignal(model, {
    signalType: 'like',
    targetId: 'confess-1',
    topics: ['hostel'],
    authorKey: 'secret_handle',
    anonymous: true,
    format: 'confession',
  }, t0 + 2000)

  assert.equal(model.authors.secret_handle, undefined)
  assert.ok((model.topics.hostel ?? 0) > 0.25)

  // Time decay fades stale affinities over weeks
  const decayed = applyTimeDecay(model, t0 + 21 * 86_400_000)
  assert.ok(decayed.topics.technology < model.topics.technology * 0.6)
})

test('personalization toggle controls whether learned tastes affect For You ranking', () => {
  const now = Date.now()
  const model = mergeExplicitTopics(createEmptyModel(now), { placements: 0.95 })
  const learned = learnFromSignal(model, {
    signalType: 'share',
    targetId: 'seed',
    topics: ['placements'],
    authorKey: 'mentor_dev',
    format: 'text',
  }, now)

  const placementPost = makePost({
    id: 'p-place',
    handle: 'mentor_dev',
    body: 'Complete roadmap for campus placements, resume reviews, and OA prep #placements',
    likes: 4,
    comments: 2,
    createdAt: new Date(now - 3 * 3600_000).toISOString(),
  })
  const sportsPost = makePost({
    id: 'p-sports',
    handle: 'sports_club',
    body: 'Cricket match highlights from main ground today #cricket',
    likes: 4,
    comments: 2,
    createdAt: new Date(now - 3 * 3600_000).toISOString(),
  })

  const personalized = rankForYouFeed([sportsPost, placementPost], {
    model: learned,
    personalizationEnabled: true,
    nowMs: now,
    seedKey: 'test-seed',
  })
  assert.equal(personalized[0].post.id, 'p-place')
  assert.ok(personalized[0].breakdown.topicMatch > personalized[1].breakdown.topicMatch)

  const neutral = rankForYouFeed([sportsPost, placementPost], {
    model: learned,
    personalizationEnabled: false,
    nowMs: now,
    seedKey: 'test-seed',
  })
  assert.equal(neutral[0].breakdown.topicMatch, 0)
  assert.equal(neutral[0].breakdown.formatMatch, 0)
})

test('diversifySlate breaks up author monopolies and respects hidden/muted content', () => {
  const now = Date.now()
  let model = createEmptyModel(now)
  model = learnFromSignal(model, { signalType: 'hide', targetId: 'spam-1' }, now)

  const posts: CampusPost[] = [
    makePost({ id: 'spam-1', handle: 'spammer', body: 'Hidden spam post', likes: 99, createdAt: new Date(now - 1000).toISOString() }),
    makePost({ id: 'a-1', handle: 'alpha', likes: 50, comments: 10, createdAt: new Date(now - 60_000).toISOString() }),
    makePost({ id: 'a-2', handle: 'alpha', likes: 48, comments: 10, createdAt: new Date(now - 65_000).toISOString() }),
    makePost({ id: 'a-3', handle: 'alpha', likes: 46, comments: 10, createdAt: new Date(now - 70_000).toISOString() }),
    makePost({ id: 'b-1', handle: 'beta', likes: 22, comments: 6, createdAt: new Date(now - 80_000).toISOString() }),
    makePost({ id: 'c-1', handle: 'gamma', likes: 20, comments: 5, createdAt: new Date(now - 90_000).toISOString() }),
  ]

  const ranked = rankForYouFeed(posts, {
    model,
    personalizationEnabled: true,
    mutedHandles: new Set(['muted_user']),
    nowMs: now,
    seedKey: 'div-test',
  })

  // Hidden post is removed
  assert.equal(ranked.some(r => r.post.id === 'spam-1'), false)
  // Author 'alpha' should NOT hold positions 0, 1, 2 consecutively
  const firstTwoHandles = ranked.slice(0, 2).map(r => r.post.handle)
  assert.notDeepEqual(firstTwoHandles, ['alpha', 'alpha'])
})

test('rankReelsFeed pins deep-linked reel and demotes already-watched reels', () => {
  const now = Date.now()
  let model = createEmptyModel(now)
  model = learnFromSignal(model, { signalType: 'impression', targetId: 'reel-seen', topics: ['fests'] }, now)

  const reels: CampusPost[] = [
    makePost({ id: 'reel-seen', kind: 'reel', handle: 'u1', likes: 20, createdAt: new Date(now - 3600_000).toISOString() }),
    makePost({ id: 'reel-fresh', kind: 'reel', handle: 'u2', likes: 20, createdAt: new Date(now - 3600_000).toISOString() }),
    makePost({ id: 'reel-pin', kind: 'reel', handle: 'u3', likes: 2, createdAt: new Date(now - 10 * 3600_000).toISOString() }),
  ]

  const ranked = rankReelsFeed(reels, {
    model,
    personalizationEnabled: true,
    pinnedReelId: 'reel-pin',
    nowMs: now,
    seedKey: 'reels-seed',
  })

  assert.equal(ranked[0].post.id, 'reel-pin')
  const freshIdx = ranked.findIndex(r => r.post.id === 'reel-fresh')
  const seenIdx = ranked.findIndex(r => r.post.id === 'reel-seen')
  assert.ok(freshIdx < seenIdx)
})

test('rankDiscoveryPosts favors high-velocity breakout posts over older stale ones', () => {
  const now = Date.now()
  const stale = makePost({
    id: 'stale',
    handle: 'old_user',
    likes: 15,
    comments: 4,
    createdAt: new Date(now - 60 * 3600_000).toISOString(),
  })
  const breakout = makePost({
    id: 'breakout',
    handle: 'rising_user',
    likes: 14,
    comments: 8,
    reposts: 4,
    createdAt: new Date(now - 1 * 3600_000).toISOString(),
  })

  const ranked = rankDiscoveryPosts([stale, breakout], { nowMs: now, seedKey: 'disc' })
  assert.equal(ranked[0].id, 'breakout')
})

test('rankPeopleSuggestions elevates same-college classmates over distant accounts', () => {
  const ranked = rankPeopleSuggestions(
    [
      { id: 'u1', display_name: 'Far Student', username: 'far', avatar_url: null, college_id: 'c2', college: 'Other', bio: '' },
      { id: 'u2', display_name: 'Campus Peer', username: 'peer', avatar_url: 'x.jpg', college_id: 'c1', college: 'IIT', bio: 'Building React apps and robotics' },
    ],
    { viewerCollegeId: 'c1', viewerCollege: 'IIT', seedKey: 'ppl' },
  )
  assert.equal(ranked[0].id, 'u2')
})

test('telemetry enforces strict consent boundaries and strips confession attribution', () => {
  setTelemetryScope('anon')
  saveLocalConsentFallback(true, false, 'anon')
  recordBehavioralSignal({
    signalType: 'like',
    targetKind: 'post',
    targetId: 'p-1',
    surface: 'for_you',
  }, 'anon')
  assert.equal(getQueuedSignalCount(), 0)

  const confessionPayload = buildQueuedSignal({
    signalType: 'like',
    targetKind: 'post',
    targetId: 'conf-99',
    anonymous: true,
    topics: ['campus_life'],
    dwellMs: 4200,
    surface: 'for_you',
    context: { hasMedia: false },
  }, 'android')
  assert.equal(confessionPayload.target_kind, 'confession')
  assert.equal(confessionPayload.context.platform, 'android_app')
  assert.equal(confessionPayload.dwell_ms, 4200)
})

test('remote algorithm weights override scoring multipliers and reset cleanly', () => {
  const now = Date.now()
  const post = makePost({ id: 'w-1', likes: 30, comments: 10, createdAt: new Date(now - 2 * 3600_000).toISOString() })
  const base = scorePost(post, { nowMs: now, seedKey: 'w' })
  setActiveAlgorithmWeights({ engagement_weight: 2.5 })
  try {
    const boosted = scorePost(post, { nowMs: now, seedKey: 'w' })
    assert.ok(boosted.breakdown.engagement > base.breakdown.engagement * 2.4)
  } finally {
    setActiveAlgorithmWeights(DEFAULT_ALGORITHM_WEIGHTS)
    assert.equal(getActiveAlgorithmWeights().engagement_weight, 1.0)
  }
})

test('offline outbox distinguishes network drops from server authorization errors', () => {
  assert.equal(isLikelyNetworkError(new TypeError('Failed to fetch')), true)
  assert.equal(isLikelyNetworkError(new Error('new row violates row-level security policy')), false)
})

test('checkShouldPromptConsent never re-prompts once a user has saved consent', async () => {
  const scope = 'user-consent-test-1'
  setTelemetryScope(scope)
  const saved = saveLocalConsentFallback(true, false, scope)
  assert.equal(hasConsentDecision(saved), true)
  const res = await checkShouldPromptConsent(scope)
  assert.equal(res.shouldPrompt, false)
  assert.equal(res.state.personalizationEnabled, true)
  assert.equal(res.state.trainingConsent, false)

  // Unprompted / fresh offline scope without server confirmation must NOT falsely pop up either
  const unconfirmed = await checkShouldPromptConsent('fresh-offline-user')
  assert.equal(unconfirmed.shouldPrompt, false)
})
