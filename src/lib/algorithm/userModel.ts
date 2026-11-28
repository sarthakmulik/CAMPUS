/**
 * Online Per-User Taste Model (client-side + persistence).
 *
 * Updates bounded [0, 1] affinities asymptotically whenever the member likes,
 * saves, comments, votes in polls, watches reels, opens profiles, searches, or
 * hides/skips content. Persists locally per cacheScope (never shared across
 * accounts on the same phone) and strictly separates on-device ranking from
 * server training-data upload (consent-gated in telemetry.ts).
 */

import * as clientCache from '../cache'
import type { TopicKey } from '../pulse/config'
import type { ContentFormat } from './features'

export type SignalType =
  | 'impression'
  | 'dwell'
  | 'skip'
  | 'like'
  | 'unlike'
  | 'save'
  | 'unsave'
  | 'comment'
  | 'share'
  | 'repost'
  | 'poll_vote'
  | 'reel_watch'
  | 'reel_complete'
  | 'reel_skip'
  | 'profile_open'
  | 'follow'
  | 'unfollow'
  | 'hide'
  | 'report'
  | 'search'
  | 'topic_click'

export type UserTasteModel = {
  version: 1
  topics: Record<string, number>
  hashtags: Record<string, number>
  authors: Record<string, number>
  formats: Record<ContentFormat, number>
  seenCounts: Record<string, { count: number; lastMs: number }>
  hiddenIds: string[]
  totalSignals: number
  updatedAt: number
}

export type ModelSignalInput = {
  signalType: SignalType
  targetId?: string | null
  topics?: string[]
  hashtags?: string[]
  /** Author handle or id. MUST be omitted for anonymous confessions. */
  authorKey?: string | null
  anonymous?: boolean
  format?: ContentFormat | null
  dwellMs?: number
}

const MODEL_CACHE_KEY = 'algo:user_model:v1'
const MAX_AGE_MS = 90 * 24 * 60 * 60_000
const MAX_HASHTAGS = 40
const MAX_AUTHORS = 60
const MAX_SEEN = 200
const MAX_HIDDEN = 100

const POSITIVE_LR: Partial<Record<SignalType, number>> = {
  dwell: 0.08,
  like: 0.22,
  save: 0.34,
  comment: 0.32,
  share: 0.36,
  repost: 0.30,
  poll_vote: 0.20,
  reel_watch: 0.14,
  reel_complete: 0.30,
  profile_open: 0.18,
  follow: 0.38,
  search: 0.16,
  topic_click: 0.28,
}

const NEGATIVE_MULTIPLIER: Partial<Record<SignalType, number>> = {
  unlike: 0.88,
  unsave: 0.84,
  unfollow: 0.55,
  skip: 0.92,
  reel_skip: 0.82,
  hide: 0.45,
  report: 0.25,
}

export function createEmptyModel(nowMs = Date.now()): UserTasteModel {
  return {
    version: 1,
    topics: {},
    hashtags: {},
    authors: {},
    formats: {
      reel: 0.5,
      carousel: 0.5,
      photo: 0.5,
      poll: 0.5,
      confession: 0.5,
      text: 0.5,
    },
    seenCounts: {},
    hiddenIds: [],
    totalSignals: 0,
    updatedAt: nowMs,
  }
}

function asymptoticUp(current: number, lr: number): number {
  const c = Math.max(0, Math.min(1, current || 0))
  return Math.min(1, +(c + lr * (1 - c)).toFixed(4))
}

function decayDown(current: number, factor: number, floor = 0.02): number {
  const c = Math.max(0, Math.min(1, current || 0))
  return Math.max(floor, +(c * factor).toFixed(4))
}

function pruneTopEntries(map: Record<string, number>, maxEntries: number): Record<string, number> {
  const entries = Object.entries(map)
  if (entries.length <= maxEntries) return map
  entries.sort((a, b) => b[1] - a[1])
  return Object.fromEntries(entries.slice(0, maxEntries))
}

function pruneSeen(seen: UserTasteModel['seenCounts'], maxEntries: number): UserTasteModel['seenCounts'] {
  const entries = Object.entries(seen)
  if (entries.length <= maxEntries) return seen
  entries.sort((a, b) => b[1].lastMs - a[1].lastMs)
  return Object.fromEntries(entries.slice(0, maxEntries))
}

/** Apply gentle temporal decay so old interests fade over weeks. */
export function applyTimeDecay(model: UserTasteModel, nowMs = Date.now()): UserTasteModel {
  const elapsedDays = Math.max(0, (nowMs - (model.updatedAt || nowMs)) / 86_400_000)
  if (elapsedDays < 1) return model
  const decay = Math.pow(0.5, elapsedDays / 21) // 21-day half-life
  const topics: Record<string, number> = {}
  for (const [k, v] of Object.entries(model.topics)) topics[k] = +(v * decay).toFixed(4)
  const hashtags: Record<string, number> = {}
  for (const [k, v] of Object.entries(model.hashtags)) hashtags[k] = +(v * decay).toFixed(4)
  const authors: Record<string, number> = {}
  for (const [k, v] of Object.entries(model.authors)) authors[k] = +(v * decay).toFixed(4)
  const formats = { ...model.formats }
  for (const k of Object.keys(formats) as ContentFormat[]) {
    formats[k] = +(0.5 + (formats[k] - 0.5) * decay).toFixed(4)
  }
  return {
    ...model,
    topics,
    hashtags,
    authors,
    formats,
    updatedAt: nowMs,
  }
}

/** Pure update step for the in-memory user taste model. */
export function learnFromSignal(
  prevModel: UserTasteModel,
  input: ModelSignalInput,
  nowMs = Date.now(),
): UserTasteModel {
  const base = applyTimeDecay(prevModel, nowMs)
  const signal = input.signalType

  const topics = { ...base.topics }
  const hashtags = { ...base.hashtags }
  const authors = { ...base.authors }
  const formats = { ...base.formats }
  const seenCounts = { ...base.seenCounts }
  let hiddenIds = base.hiddenIds

  // Impressions & reels/dwell gently track repetition/fatigue
  if ((signal === 'impression' || signal === 'reel_watch' || signal === 'dwell') && input.targetId) {
    const prevSeen = seenCounts[input.targetId]
    // Ignore duplicate impression bursts inside 30s
    if (!prevSeen || nowMs - prevSeen.lastMs > 30_000 || signal !== 'impression') {
      seenCounts[input.targetId] = {
        count: Math.min(20, (prevSeen?.count ?? 0) + (signal === 'impression' ? 1 : 0)),
        lastMs: nowMs,
      }
    }
  }

  if ((signal === 'hide' || signal === 'report') && input.targetId) {
    if (!hiddenIds.includes(input.targetId)) {
      hiddenIds = [input.targetId, ...hiddenIds].slice(0, MAX_HIDDEN)
    }
  }

  let lr = POSITIVE_LR[signal] ?? 0
  if (signal === 'dwell' && input.dwellMs) {
    // Longer reads give slightly higher weight up to 0.18
    lr = Math.min(0.18, 0.05 + (input.dwellMs / 25_000) * 0.13)
  }
  if (signal === 'reel_watch' && input.dwellMs && input.dwellMs >= 8000) {
    lr = 0.22
  }
  const neg = NEGATIVE_MULTIPLIER[signal]

  const cleanTopics = (input.topics ?? []).map(t => t.toLowerCase().trim()).filter(Boolean).slice(0, 6)
  const cleanTags = (input.hashtags ?? []).map(t => t.toLowerCase().replace(/^#/, '').trim()).filter(Boolean).slice(0, 6)

  if (lr > 0) {
    for (const t of cleanTopics) {
      topics[t] = asymptoticUp(topics[t] ?? 0.15, lr)
    }
    for (const tag of cleanTags) {
      hashtags[tag] = asymptoticUp(hashtags[tag] ?? 0.1, lr * 0.85)
    }
    if (!input.anonymous && input.authorKey) {
      authors[input.authorKey] = asymptoticUp(authors[input.authorKey] ?? 0.12, lr * 0.95)
    }
    if (input.format && formats[input.format] !== undefined) {
      formats[input.format] = asymptoticUp(formats[input.format], lr * 0.45)
    }
  } else if (neg !== undefined) {
    for (const t of cleanTopics) {
      if (topics[t] !== undefined) topics[t] = decayDown(topics[t], neg)
    }
    for (const tag of cleanTags) {
      if (hashtags[tag] !== undefined) hashtags[tag] = decayDown(hashtags[tag], neg)
    }
    if (!input.anonymous && input.authorKey && authors[input.authorKey] !== undefined) {
      authors[input.authorKey] = decayDown(authors[input.authorKey], neg)
    }
    if (input.format && formats[input.format] !== undefined) {
      formats[input.format] = Math.max(0.15, +(formats[input.format] * (0.85 + 0.15 * neg)).toFixed(4))
    }
  }

  return {
    version: 1,
    topics,
    hashtags: pruneTopEntries(hashtags, MAX_HASHTAGS),
    authors: pruneTopEntries(authors, MAX_AUTHORS),
    formats,
    seenCounts: pruneSeen(seenCounts, MAX_SEEN),
    hiddenIds,
    totalSignals: base.totalSignals + 1,
    updatedAt: nowMs,
  }
}

/** Sync explicit Pulse onboarding/settings topic weights into the ranking model. */
export function mergeExplicitTopics(
  model: UserTasteModel,
  explicit: Partial<Record<TopicKey, number>>,
  nowMs = Date.now(),
): UserTasteModel {
  const topics = { ...model.topics }
  for (const [k, score] of Object.entries(explicit)) {
    if (typeof score !== 'number' || !Number.isFinite(score)) continue
    const bounded = Math.max(0, Math.min(1, score))
    // Blend explicit Pulse interest gently without overwriting strong organic behavior
    topics[k] = +(Math.max(topics[k] ?? 0, bounded * 0.85)).toFixed(4)
  }
  return { ...model, topics, updatedAt: nowMs }
}

// Synchronous per-scope memory mirror so UI ranking useMemos stay instant.
const scopeModels = new Map<string, UserTasteModel>()
let persistTimer: ReturnType<typeof setTimeout> | null = null

export function peekUserModel(scope = 'public'): UserTasteModel {
  const mem = scopeModels.get(scope)
  if (mem) return mem
  const disk = clientCache.peek<UserTasteModel>(MODEL_CACHE_KEY, scope)
  if (disk && Date.now() - disk.savedAt <= MAX_AGE_MS && disk.value?.version === 1) {
    scopeModels.set(scope, disk.value)
    return disk.value
  }
  const fresh = createEmptyModel()
  scopeModels.set(scope, fresh)
  return fresh
}

export async function loadUserModel(scope = 'public'): Promise<UserTasteModel> {
  const mem = scopeModels.get(scope)
  if (mem) return mem
  const loaded = await clientCache.get<UserTasteModel>(MODEL_CACHE_KEY, scope)
  if (loaded && Date.now() - loaded.savedAt <= MAX_AGE_MS && loaded.value?.version === 1) {
    scopeModels.set(scope, loaded.value)
    return loaded.value
  }
  const fresh = createEmptyModel()
  scopeModels.set(scope, fresh)
  return fresh
}

function schedulePersist(scope: string, model: UserTasteModel): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    void clientCache.set(MODEL_CACHE_KEY, model, scope).catch(() => undefined)
  }, 600)
}

export function applyUserSignal(scope: string, input: ModelSignalInput, nowMs = Date.now()): UserTasteModel {
  const current = peekUserModel(scope)
  const next = learnFromSignal(current, input, nowMs)
  scopeModels.set(scope, next)
  schedulePersist(scope, next)
  return next
}

export function syncExplicitTopicsToScope(
  scope: string,
  explicit: Partial<Record<TopicKey, number>>,
): UserTasteModel {
  const current = peekUserModel(scope)
  const next = mergeExplicitTopics(current, explicit)
  scopeModels.set(scope, next)
  schedulePersist(scope, next)
  return next
}

export async function clearUserModel(scope?: string): Promise<void> {
  if (scope) {
    scopeModels.delete(scope)
    await clientCache.drop(MODEL_CACHE_KEY, scope)
  } else {
    scopeModels.clear()
  }
}
