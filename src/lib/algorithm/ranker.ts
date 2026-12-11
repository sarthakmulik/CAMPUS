/**
 * Two-stage multi-signal ranking engine + MMR slate diversity re-ranker.
 *
 * Stage 1 (Candidate Scoring):
 *   Combines recency, Bayesian discussion-weighted engagement, social graph
 *   affinity, learned topic/hashtag/format preferences, campus proximity,
 *   Pulse seasonal context, exploration UCB-style bonus, and fatigue/negative
 *   suppression. Falls back cleanly to non-personalized campus quality + recency
 *   when `personalizationEnabled === false` or during cold start.
 *
 * Stage 2 (Diversity & Exploration Re-ranking):
 *   Prevents author/format/topic clustering (no 3 posts in a row from one
 *   account or 4 text polls stacked consecutively) and injects bounded
 *   exploration slots so newer campus voices and unseen topics surface fairly.
 */

import { seededJitter } from '../pulse/engine'
import { closedPollExpiryPenalty } from '../polls'
import type { CampusPost, PollState } from '../../types'

export type PersonCandidate = {
  id: string
  username?: string | null
  avatar_url?: string | null
  college_id?: string | null
  college?: string | null
  bio?: string | null
}
import { extractPostFeatures, type ContentFormat, type PostFeatures } from './features'
import type { UserTasteModel } from './userModel'

export type AlgorithmWeights = {
  recency_weight: number
  engagement_weight: number
  social_weight: number
  topic_weight: number
  format_weight: number
  campus_weight: number
  exploration_weight: number
  fatigue_weight: number
}

export const DEFAULT_ALGORITHM_WEIGHTS: AlgorithmWeights = {
  recency_weight: 1.0,
  engagement_weight: 1.0,
  social_weight: 1.0,
  topic_weight: 1.0,
  format_weight: 1.0,
  campus_weight: 1.0,
  exploration_weight: 1.0,
  fatigue_weight: 1.0,
}

let activeWeights: AlgorithmWeights = { ...DEFAULT_ALGORITHM_WEIGHTS }

export function setActiveAlgorithmWeights(next?: Partial<AlgorithmWeights> | null): AlgorithmWeights {
  if (!next) {
    activeWeights = { ...DEFAULT_ALGORITHM_WEIGHTS }
    return activeWeights
  }
  activeWeights = {
    recency_weight: Number.isFinite(next.recency_weight) ? Number(next.recency_weight) : DEFAULT_ALGORITHM_WEIGHTS.recency_weight,
    engagement_weight: Number.isFinite(next.engagement_weight) ? Number(next.engagement_weight) : DEFAULT_ALGORITHM_WEIGHTS.engagement_weight,
    social_weight: Number.isFinite(next.social_weight) ? Number(next.social_weight) : DEFAULT_ALGORITHM_WEIGHTS.social_weight,
    topic_weight: Number.isFinite(next.topic_weight) ? Number(next.topic_weight) : DEFAULT_ALGORITHM_WEIGHTS.topic_weight,
    format_weight: Number.isFinite(next.format_weight) ? Number(next.format_weight) : DEFAULT_ALGORITHM_WEIGHTS.format_weight,
    campus_weight: Number.isFinite(next.campus_weight) ? Number(next.campus_weight) : DEFAULT_ALGORITHM_WEIGHTS.campus_weight,
    exploration_weight: Number.isFinite(next.exploration_weight) ? Number(next.exploration_weight) : DEFAULT_ALGORITHM_WEIGHTS.exploration_weight,
    fatigue_weight: Number.isFinite(next.fatigue_weight) ? Number(next.fatigue_weight) : DEFAULT_ALGORITHM_WEIGHTS.fatigue_weight,
  }
  return activeWeights
}

export function getActiveAlgorithmWeights(): AlgorithmWeights {
  return activeWeights
}

export type RankingContext = {
  model?: UserTasteModel | null
  personalizationEnabled?: boolean
  followHandles?: Set<string>
  viewerCollege?: string | null
  viewerCollegeId?: string | null
  mutedHandles?: Set<string>
  blockedHandles?: Set<string>
  weights?: Partial<AlgorithmWeights> | null
  /** Stable session seed (e.g. date + user id) for fair tie-break exploration. */
  seedKey?: string
  nowMs?: number
  /** Disable heavy author diversity when viewing a single person's feed. */
  singleAuthorMode?: boolean
  /** Optional hydrated poll states so recently closed polls decay below active polls. */
  pollStates?: Record<string, PollState | null | undefined>
}

export type ScoreBreakdown = {
  recency: number
  engagement: number
  socialAffinity: number
  topicMatch: number
  formatMatch: number
  campusMatch: number
  exploration: number
  fatiguePenalty: number
}

export type RankedPost = {
  post: CampusPost
  score: number
  baseScore: number
  reason: string
  features: PostFeatures
  breakdown: ScoreBreakdown
  isExploration?: boolean
}

function sameCampus(post: CampusPost, ctx: RankingContext): boolean {
  if (ctx.viewerCollegeId && post.collegeId) {
    return post.collegeId === ctx.viewerCollegeId
  }
  if (ctx.viewerCollege && post.college) {
    const a = post.college.trim().toLowerCase()
    const b = ctx.viewerCollege.trim().toLowerCase()
    return Boolean(a && a !== 'your college' && a === b)
  }
  return false
}

function topicAffinity(features: PostFeatures, model: UserTasteModel): { score: number; topTopic: string | null } {
  let best = 0
  let sum = 0
  let topTopic: string | null = null

  for (const t of features.topics) {
    const w = model.topics[t] ?? 0
    sum += w
    if (w > best) {
      best = w
      topTopic = t
    }
  }
  for (const tag of features.hashtags) {
    const hw = model.hashtags[tag] ?? 0
    if (hw > 0) sum += hw * 0.7
  }
  const normalized = Math.min(1.5, best * 0.8 + Math.min(0.7, sum * 0.35))
  return { score: normalized, topTopic }
}

function pickReason(
  b: ScoreBreakdown,
  followed: boolean,
  isLocalCampus: boolean,
  topTopic: string | null,
): string {
  if (followed && b.socialAffinity >= 1.2) return 'From someone you follow'
  if (b.topicMatch >= 0.9 && topTopic) return `Matches your ${topTopic.replace(/_/g, ' ')} interest`
  if (isLocalCampus && b.recency >= 4) return 'Fresh on your campus'
  if (b.engagement >= 3.2) return 'Sparking campus conversation'
  if (b.exploration >= 0.45) return 'New voice to discover'
  if (isLocalCampus) return 'Popular at your college'
  return 'Fresh across campuses'
}

/**
 * Score a single post across 8 interpretable signals.
 */
export function scorePost(
  post: CampusPost,
  ctx: RankingContext,
  precomputed?: PostFeatures,
): RankedPost {
  const nowMs = ctx.nowMs ?? Date.now()
  const features = precomputed ?? extractPostFeatures(post, nowMs)
  const model = ctx.model
  const canPersonalize = (ctx.personalizationEnabled ?? true) && Boolean(model)

  const followed = !post.anonymous && Boolean(ctx.followHandles?.has(post.handle))
  const isLocalCampus = sameCampus(post, ctx)
  const w: AlgorithmWeights = ctx.weights
    ? { ...activeWeights, ...ctx.weights }
    : activeWeights

  // 1. Dual-horizon recency (fresh campus pulse stays on top, great posts linger)
  const recency = (6.2 * features.freshBoost + 2.4 * features.tailDecay) * features.richnessFactor * w.recency_weight

  // 2. Bayesian discussion-weighted engagement quality
  const engagement =
    (1.55 * features.engagementQuality +
      1.15 * features.discussionRatio * Math.min(3, features.engagementQuality)) * w.engagement_weight

  // 3. Social graph + learned creator affinity (never leaks on anonymous confessions)
  let authorAffinity = 0
  if (canPersonalize && model && !post.anonymous) {
    authorAffinity = model.authors[post.handle] ?? model.authors[post.authorId ?? ''] ?? 0
  }
  const socialAffinity = ((followed ? 1.55 : 0) + (canPersonalize ? authorAffinity * 1.45 : 0)) * w.social_weight

  // 4. Topic + hashtag alignment
  const coldScale = canPersonalize && model
    ? Math.min(1, 0.35 + (model.totalSignals / 16) * 0.65)
    : 0
  const topicRes = canPersonalize && model
    ? topicAffinity(features, model)
    : { score: 0, topTopic: null }
  const topicMatch = topicRes.score * 2.1 * coldScale * w.topic_weight

  // 5. Format preference (reels vs polls vs carousels vs confessions vs text)
  const rawFormat = canPersonalize && model ? (model.formats[features.format] ?? 0.5) : 0.5
  const formatMatch = (rawFormat - 0.5) * 1.6 * coldScale * w.format_weight

  // 6. Campus proximity + seasonal lift
  const campusMatch = ((isLocalCampus ? 1.35 : 0) + features.seasonalLift) * w.campus_weight

  // 7. Exploration UCB-style deterministic jitter (helps new/low-impression items)
  const dayKey = new Date(nowMs).toISOString().slice(0, 10)
  const jitter = seededJitter(ctx.seedKey ?? 'feed', dayKey, post.id)
  const unseenAuthorBoost = !followed && !post.anonymous && authorAffinity === 0 ? 0.25 : 0
  const freshUnexplored = features.ageHours < 36 && post.likes < 6 ? 0.35 : 0
  const exploration = ((jitter * 0.45) + unseenAuthorBoost + freshUnexplored) * w.exploration_weight

  // 8. Repetition, expired-poll grace decay & explicit negative feedback penalty
  const seen = model?.seenCounts[post.id]?.count ?? 0
  const fatiguePenalty = seen > 0 ? Math.min(3.2, Math.log2(1 + seen) * 1.15) * w.fatigue_weight : 0
  const pollPenalty = post.kind === 'poll'
    ? closedPollExpiryPenalty(post, ctx.pollStates?.[post.id], { following: ctx.followHandles, nowMs })
    : 0
  const hiddenPenalty = model?.hiddenIds.includes(post.id) ? 100 : 0

  const baseScore =
    recency +
    engagement +
    socialAffinity +
    topicMatch +
    formatMatch +
    campusMatch +
    exploration -
    fatiguePenalty -
    pollPenalty -
    hiddenPenalty

  const breakdown: ScoreBreakdown = {
    recency: +recency.toFixed(3),
    engagement: +engagement.toFixed(3),
    socialAffinity: +socialAffinity.toFixed(3),
    topicMatch: +topicMatch.toFixed(3),
    formatMatch: +formatMatch.toFixed(3),
    campusMatch: +campusMatch.toFixed(3),
    exploration: +exploration.toFixed(3),
    fatiguePenalty: +(fatiguePenalty + hiddenPenalty).toFixed(3),
  }

  return {
    post,
    score: baseScore,
    baseScore,
    reason: pickReason(breakdown, followed, isLocalCampus, topicRes.topTopic),
    features,
    breakdown,
  }
}

/**
 * MMR-style slate re-ranker: balances top relevance with author, topic,
 * and format diversity across adjacent positions in the feed.
 */
export function diversifySlate(
  scored: RankedPost[],
  opts: { singleAuthorMode?: boolean; explorationSlots?: boolean } = {},
): RankedPost[] {
  if (scored.length <= 2) return scored.slice().sort((a, b) => b.score - a.score)

  const pool = scored.slice().sort((a, b) => b.baseScore - a.baseScore)
  const result: RankedPost[] = []
  const authorCounts = new Map<string, number>()
  const formatCounts = new Map<ContentFormat, number>()
  const recentTopics: string[] = []
  const recentAuthors: string[] = []
  const recentFormats: ContentFormat[] = []

  // Identify fresh discovery candidates (not from followed creators & low fatigue)
  const explorationEvery = opts.explorationSlots === false ? 0 : 5

  while (pool.length > 0) {
    const pos = result.length
    const isExplorationSlot =
      explorationEvery > 0 &&
      pos >= 3 &&
      pos % explorationEvery === 0 &&
      pool.length > 3

    let bestIdx = 0
    let bestAdjusted = -Infinity

    // Only examine top 40 remaining items for O(n * 40) crisp speed on mobile
    const windowLen = Math.min(pool.length, 40)
    for (let i = 0; i < windowLen; i++) {
      const cand = pool[i]
      const authorKey = cand.post.anonymous ? `anon:${cand.post.id}` : cand.post.handle
      const primaryTopic = cand.features.topics[0] ?? 'campus_life'
      const fmt = cand.features.format

      let diversityPenalty = 0
      if (!opts.singleAuthorMode) {
        const seenAuthorTotal = authorCounts.get(authorKey) ?? 0
        // Immediate back-to-back author penalty
        if (recentAuthors[recentAuthors.length - 1] === authorKey) diversityPenalty += 4.2
        else if (recentAuthors.slice(-3).includes(authorKey)) diversityPenalty += 2.1
        diversityPenalty += seenAuthorTotal * 0.75
      }

      // Format clustering penalty (max ~2 same format in a row)
      if (
        recentFormats.length >= 2 &&
        recentFormats[recentFormats.length - 1] === fmt &&
        recentFormats[recentFormats.length - 2] === fmt
      ) {
        diversityPenalty += 1.4
      }
      diversityPenalty += Math.max(0, (formatCounts.get(fmt) ?? 0) - 4) * 0.15

      // Topic repetition penalty in sliding window of 3
      const recentTopicHits = recentTopics.slice(-3).filter(t => t === primaryTopic).length
      diversityPenalty += recentTopicHits * 0.9

      // Exploration slot gives a controlled lift to unseen creators / fresh topics
      const exploreLift =
        isExplorationSlot &&
        cand.breakdown.fatiguePenalty === 0 &&
        (authorCounts.get(authorKey) ?? 0) === 0
          ? 2.1 * (0.4 + cand.breakdown.exploration)
          : 0

      const adjusted = cand.baseScore - diversityPenalty + exploreLift
      if (adjusted > bestAdjusted) {
        bestAdjusted = adjusted
        bestIdx = i
      }
    }

    const [chosen] = pool.splice(bestIdx, 1)
    const authorKey = chosen.post.anonymous ? `anon:${chosen.post.id}` : chosen.post.handle
    const primaryTopic = chosen.features.topics[0] ?? 'campus_life'
    const fmt = chosen.features.format

    authorCounts.set(authorKey, (authorCounts.get(authorKey) ?? 0) + 1)
    formatCounts.set(fmt, (formatCounts.get(fmt) ?? 0) + 1)
    recentAuthors.push(authorKey)
    if (recentAuthors.length > 4) recentAuthors.shift()
    recentFormats.push(fmt)
    if (recentFormats.length > 3) recentFormats.shift()
    recentTopics.push(primaryTopic)
    if (recentTopics.length > 4) recentTopics.shift()

    result.push({
      ...chosen,
      score: bestAdjusted,
      isExploration: isExplorationSlot,
    })
  }

  return result
}

function filterBlocked(posts: CampusPost[], ctx: RankingContext): CampusPost[] {
  const blocked = ctx.blockedHandles
  const muted = ctx.mutedHandles
  const hidden = ctx.model?.hiddenIds
  if (!blocked?.size && !muted?.size && !hidden?.length) return posts
  const hiddenSet = hidden?.length ? new Set(hidden) : null
  return posts.filter(p => {
    if (hiddenSet?.has(p.id)) return false
    if (blocked?.has(p.handle)) return false
    if (muted?.has(p.handle)) return false
    return true
  })
}

/** Main Home "For You" ranker. */
export function rankForYouFeed(posts: CampusPost[], ctx: RankingContext = {}): RankedPost[] {
  const eligible = filterBlocked(posts, ctx)
  const scored = eligible.map(post => scorePost(post, ctx))
  return diversifySlate(scored, {
    singleAuthorMode: ctx.singleAuthorMode,
    explorationSlots: true,
  })
}

/**
 * Reels ranker: prioritizes completion-friendly watch engagement, topic match,
 * fresh drops, creator diversity, and suppresses already-watched/skipped reels
 * while preserving the pinned deep-link reel at index 0 when specified.
 */
export function rankReelsFeed(
  reels: CampusPost[],
  ctx: RankingContext & { pinnedReelId?: string | null } = {},
): RankedPost[] {
  const eligible = filterBlocked(reels, ctx)
  const nowMs = ctx.nowMs ?? Date.now()
  const model = ctx.model
  const canPersonalize = (ctx.personalizationEnabled ?? true) && Boolean(model)

  const scored: RankedPost[] = eligible.map(reel => {
    const base = scorePost(reel, { ...ctx, nowMs })
    const features = base.features

    // Reels stay relevant slightly longer (36h decay) and value shares/saves + comments highly
    const videoMomentum = Math.log2(1 + reel.likes * 1.1 + reel.comments * 2.8 + reel.reposts * 3.0)
    const reelRecency = 5.4 * Math.exp(-features.ageHours / 20) + 2.2 * Math.exp(-features.ageHours / 60)
    const reelTopicBoost = canPersonalize && model
      ? topicAffinity(features, model).score * 2.4
      : 0

    // Avoid showing the same seen reel right at top again unless few reels exist
    const seenCount = model?.seenCounts[reel.id]?.count ?? 0
    const repeatDrop = seenCount > 0 ? Math.min(6.5, 2.2 + seenCount * 1.8) : 0

    const reelScore =
      reelRecency +
      videoMomentum * 1.45 +
      base.breakdown.socialAffinity +
      reelTopicBoost +
      base.breakdown.campusMatch +
      base.breakdown.exploration -
      repeatDrop -
      (model?.hiddenIds.includes(reel.id) ? 100 : 0)

    return {
      ...base,
      score: reelScore,
      baseScore: reelScore,
      reason: base.reason,
    }
  })

  const diversified = diversifySlate(scored, { explorationSlots: true })

  if (ctx.pinnedReelId) {
    const idx = diversified.findIndex(r => r.post.id === ctx.pinnedReelId)
    if (idx > 0) {
      const [pinned] = diversified.splice(idx, 1)
      diversified.unshift(pinned)
    }
  }
  return diversified
}

/**
 * Discovery tab post ranker: balances breakout virality (engagement / age)
 * with personalized topic match and strong creator diversity.
 */
export function rankDiscoveryPosts(posts: CampusPost[], ctx: RankingContext = {}): CampusPost[] {
  const eligible = filterBlocked(posts, ctx)
  const nowMs = ctx.nowMs ?? Date.now()

  const scored: RankedPost[] = eligible.map(post => {
    const base = scorePost(post, { ...ctx, nowMs })
    // Velocity metric: engagement per dampened age hour rewards breakout posts
    const velocity =
      (post.likes * 1.2 + post.comments * 2.6 + post.reposts * 2.8) /
      Math.pow(base.features.ageHours + 2, 1.15)
    const viralLift = Math.log2(1 + Math.max(0, velocity) * 6) * 2.0
    const combined = base.baseScore * 0.72 + viralLift
    return {
      ...base,
      score: combined,
      baseScore: combined,
    }
  })

  return diversifySlate(scored, { explorationSlots: true }).map(r => r.post)
}

/**
 * People discovery ranker: elevates shared college, mutual social proximity,
 * creator bio completeness, and learned creator affinity.
 */
export function rankPeopleSuggestions<T extends PersonCandidate>(
  people: T[],
  ctx: Pick<RankingContext, 'model' | 'personalizationEnabled' | 'followHandles' | 'viewerCollege' | 'viewerCollegeId' | 'seedKey' | 'nowMs'> & { followedIds?: Set<string> } = {},
): T[] {
  const model = ctx.model
  const canPersonalize = (ctx.personalizationEnabled ?? true) && Boolean(model)
  const dayKey = new Date(ctx.nowMs ?? Date.now()).toISOString().slice(0, 10)

  const scored = people.map(person => {
    let score = 0
    const isFollowed = Boolean(ctx.followedIds?.has(person.id))
    const sameId = Boolean(ctx.viewerCollegeId && person.college_id && person.college_id === ctx.viewerCollegeId)
    const sameName = Boolean(
      ctx.viewerCollege &&
      person.college &&
      person.college.trim().toLowerCase() === ctx.viewerCollege.trim().toLowerCase()
    )

    if (sameId || sameName) score += 4.5
    if (person.avatar_url) score += 1.4
    if (person.bio && person.bio.trim().length > 10) score += 1.0
    if (isFollowed) score -= 3.5 // Suggest new classmates first in discovery

    if (canPersonalize && model && person.username) {
      score += (model.authors[person.username] ?? 0) * 2.5
    }
    if (person.bio) {
      const bioTopics = extractPostFeatures(
        {
          id: person.id,
          author: person.username ?? person.id,
          handle: person.username ?? person.id,
          initials: '',
          college: person.college ?? '',
          time: '',
          kind: 'post',
          body: person.bio,
          likes: 0,
          comments: 0,
          reposts: 0,
          liked: false,
          reposted: false,
        },
        Date.now(),
      ).topics
      if (canPersonalize && model) {
        for (const t of bioTopics) score += (model.topics[t] ?? 0) * 1.4
      }
    }

    score += seededJitter(ctx.seedKey ?? 'people', dayKey, person.id) * 0.65
    return { person, score }
  })

  scored.sort((a, b) => b.score - a.score)
  return scored.map(s => s.person)
}

/** Drop-in upgrade for `db.forYouScore(...)` keeping backward compatibility. */
export function computeCompatibleForYouScore(
  post: CampusPost,
  viewerFollowed: boolean,
  sameCollege: boolean,
  model?: UserTasteModel | null,
): number {
  const followHandles = viewerFollowed ? new Set([post.handle]) : undefined
  const ranked = scorePost(post, {
    model: model ?? null,
    personalizationEnabled: Boolean(model),
    followHandles,
    viewerCollege: sameCollege ? (post.college ?? 'Your college') : null,
    viewerCollegeId: sameCollege ? (post.collegeId ?? null) : null,
  })
  return ranked.score
}
