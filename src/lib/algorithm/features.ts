/**
 * Content feature extraction for the CAMPUS multi-signal ranking engine.
 *
 * Maps any feed post, reel, poll, or confession into structured ML-ready
 * features aligned with the Pulse 2.0 topic taxonomy (`pulse/config.ts`) plus
 * extracted hashtags, format class, Bayesian engagement quality, and multi-
 * horizon recency decay.
 */

import { TOPIC_KEYS, seasonTopics, type TopicKey } from '../pulse/config'
import type { CampusPost } from '../../types'

export type ContentFormat =
  | 'reel'
  | 'carousel'
  | 'photo'
  | 'poll'
  | 'confession'
  | 'text'

export type PostFeatures = {
  topics: TopicKey[]
  hashtags: string[]
  format: ContentFormat
  ageHours: number
  /** Fast-decaying freshness impulse (~1 at t=0, ~0.37 at 8h). */
  freshBoost: number
  /** Longer-tail decay (~1 at t=0, ~0.37 at 30h) so great campus posts stay discoverable. */
  tailDecay: number
  /** Smoothed, weighted engagement quality normalized roughly to [0, ~8]. */
  engagementQuality: number
  /** Conversational density (comments + shares relative to shallow likes). */
  discussionRatio: number
  /** Mild bonus for seasonal campus moments (exam weeks, fests, placements). */
  seasonalLift: number
  /** Penalty factor [0.65..1] for empty/low-signal copy. */
  richnessFactor: number
}

const TOPIC_KEYWORDS: Record<TopicKey, readonly string[]> = {
  campus_life: ['campus', 'library', 'quad', 'canteen', 'professor', 'prof', 'lecture', 'attendance', 'bunk', 'dept', 'department', 'club', 'society', 'freshers', 'senior', 'junior'],
  exams: ['exam', 'midsem', 'endsem', 'quiz', 'viva', 'assignment', 'notes', 'syllabus', 'gpa', 'cgpa', 'grade', 'result', 'lab', 'semester', 'study', 'library', 'backlog'],
  food: ['food', 'mess', 'canteen', 'maggi', 'chai', 'coffee', 'biryani', 'hostel', 'dinner', 'lunch', 'breakfast', 'pizza', 'snack', 'cafe', 'thali', 'tiffin'],
  hostel: ['hostel', 'roommate', 'warden', 'curfew', 'dorm', 'wing', 'floor', 'water', 'wifi', 'laundry', 'ac', 'cooler', 'mess'],
  commute: ['bus', 'metro', 'auto', 'cab', 'shuttle', 'train', 'traffic', 'commute', 'station', 'parking', 'gate', 'ride'],
  fests: ['fest', 'concert', 'dj', 'cultural', 'hackathon', 'event', 'stage', 'auditorium', 'audi', 'workshop', 'pronite', 'registration', 'pass', 'ticket'],
  technology: ['code', 'coding', 'ai', 'ml', 'react', 'python', 'javascript', 'app', 'build', 'github', 'linux', 'hackathon', 'software', 'tech', 'api', 'dev', 'bug'],
  placements: ['placement', 'intern', 'internship', 'resume', 'cv', 'dsa', 'leetcode', 'interview', 'offer', 'package', 'ctc', 'company', 'hr', 'oa', 'career', 'job'],
  sports: ['cricket', 'football', 'badminton', 'basketball', 'gym', 'run', 'match', 'tournament', 'ground', 'court', 'fitness', 'workout', 'win', 'medal'],
  entertainment: ['movie', 'music', 'song', 'series', 'netflix', 'anime', 'meme', 'reels', 'spotify', 'guitar', 'jam', 'comedy', 'gaming', 'valorant'],
  entrepreneurship: ['startup', 'founder', 'pitch', 'idea', 'product', 'launch', 'mvp', 'saas', 'vc', 'funding', 'design', 'growth', 'sideproject'],
}

const HASHTAG_RE = /#([a-z0-9_]{2,32})/gi
const WORD_SPLIT_RE = /[^a-z0-9]+/

const featureCache = new Map<string, { sig: string; features: PostFeatures }>()
const MAX_FEATURE_CACHE = 800

export function extractHashtags(text: string): string[] {
  if (!text) return []
  const seen = new Set<string>()
  const out: string[] = []
  HASHTAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = HASHTAG_RE.exec(text)) !== null) {
    const tag = m[1].toLowerCase()
    if (!seen.has(tag)) {
      seen.add(tag)
      out.push(tag)
      if (out.length >= 8) break
    }
  }
  return out
}

export function extractTopicsFromText(text: string, fallbackKind?: CampusPost['kind'], isPoll?: boolean): TopicKey[] {
  const lower = (text || '').toLowerCase()
  const tokens = new Set(lower.split(WORD_SPLIT_RE).filter(Boolean))
  const scored: Array<{ topic: TopicKey; hits: number }> = []

  for (const topic of TOPIC_KEYS) {
    const kws = TOPIC_KEYWORDS[topic]
    let hits = 0
    for (const kw of kws) {
      if (tokens.has(kw)) hits += 2
      else if (kw.length >= 5 && lower.includes(kw)) hits += 1
    }
    if (hits > 0) scored.push({ topic, hits })
  }

  scored.sort((a, b) => b.hits - a.hits)
  const out = scored.slice(0, 3).map(s => s.topic)

  if (out.length === 0) {
    if (fallbackKind === 'reel') out.push('entertainment')
    else if (isPoll || fallbackKind === 'confession') out.push('campus_life')
    else out.push('campus_life')
  }
  return out
}

export function classifyFormat(post: Pick<CampusPost, 'kind' | 'anonymous' | 'media' | 'poll'>): ContentFormat {
  if (post.kind === 'reel') return 'reel'
  if (post.poll) return 'poll'
  if (post.anonymous || post.kind === 'confession') return 'confession'
  const mediaCount = post.media?.length ?? 0
  if (mediaCount > 1) return 'carousel'
  if (mediaCount === 1) return 'photo'
  return 'text'
}

export function computeRecency(createdAt?: string, nowMs = Date.now()): {
  ageHours: number
  freshBoost: number
  tailDecay: number
} {
  const parsed = createdAt ? Date.parse(createdAt) : NaN
  const ageHours = Number.isFinite(parsed)
    ? Math.max(0, (nowMs - parsed) / 3_600_000)
    : 24
  return {
    ageHours,
    freshBoost: Math.exp(-ageHours / 8),
    tailDecay: Math.exp(-ageHours / 30),
  }
}

export function bayesianEngagement(post: Pick<CampusPost, 'likes' | 'comments' | 'reposts' | 'poll' | 'media' | 'body'>): {
  quality: number
  discussionRatio: number
  richnessFactor: number
} {
  const likes = Math.max(0, post.likes || 0)
  const comments = Math.max(0, post.comments || 0)
  const reposts = Math.max(0, post.reposts || 0)
  const pollVotes = Math.max(0, post.poll?.totalVotes ?? 0)

  // Meaningful interactions (comments, reposts, poll participation) weigh more
  // than passive double-taps, plus a small Bayesian smoothing prior.
  const weightedInteractions =
    likes * 1.0 +
    comments * 2.4 +
    reposts * 2.6 +
    pollVotes * 0.85

  const quality = Math.log2(1 + weightedInteractions)
  const discussionRatio = likes + comments > 0
    ? Math.min(1, (comments * 2 + reposts * 2.5) / Math.max(4, likes + comments + reposts))
    : 0

  const len = (post.body || '').trim().length
  const hasMedia = (post.media?.length ?? 0) > 0 || Boolean(post.poll)
  const richnessFactor = hasMedia || len >= 24 ? 1.0 : len >= 8 ? 0.88 : 0.72

  return { quality, discussionRatio, richnessFactor }
}

/**
 * Compute and memoize content features for a post.
 * Recomputes recency with `nowMs` while memoizing text parsing work.
 */
export function extractPostFeatures(post: CampusPost, nowMs = Date.now()): PostFeatures {
  const sig = `${post.id}|${post.likes}|${post.comments}|${post.reposts}|${post.media?.length ?? 0}|${post.body.length}|${post.poll?.totalVotes ?? 0}`
  const recency = computeRecency(post.createdAt, nowMs)
  const cached = featureCache.get(post.id)
  if (cached && cached.sig === sig) {
    return {
      ...cached.features,
      ageHours: recency.ageHours,
      freshBoost: recency.freshBoost,
      tailDecay: recency.tailDecay,
    }
  }

  const format = classifyFormat(post)
  const hashtags = extractHashtags(post.body)
  const topics = extractTopicsFromText(post.body, post.kind, Boolean(post.poll))
  const { quality, discussionRatio, richnessFactor } = bayesianEngagement(post)

  const seasonalSet = new Set(seasonTopics(new Date(nowMs)))
  const seasonalHits = topics.filter(t => seasonalSet.has(t)).length
  const seasonalLift = seasonalHits > 0 ? Math.min(0.45, seasonalHits * 0.25) : 0

  const features: PostFeatures = {
    topics,
    hashtags,
    format,
    ageHours: recency.ageHours,
    freshBoost: recency.freshBoost,
    tailDecay: recency.tailDecay,
    engagementQuality: quality,
    discussionRatio,
    seasonalLift,
    richnessFactor,
  }

  if (featureCache.size >= MAX_FEATURE_CACHE) {
    const firstKey = featureCache.keys().next().value
    if (firstKey) featureCache.delete(firstKey)
  }
  featureCache.set(post.id, { sig, features })
  return features
}

export function clearFeatureCache(): void {
  featureCache.clear()
}
