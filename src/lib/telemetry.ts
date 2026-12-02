/**
 * Privacy-safe behavioral signal recorder & explicit user consent manager.
 *
 * Strictly separates two capabilities:
 *   1. On-device personalization (`personalizationEnabled`):
 *      Updates the local `UserTasteModel` in memory + IndexedDB per user.
 *   2. Anonymized server model training (`trainingConsent`):
 *      Strictly opt-in! Only queues and uploads anonymized signals via
 *      `log_training_signals_batch` when `trainingConsent === true`.
 *
 * Private DMs, emails, phone numbers, and anonymous confession author IDs
 * are NEVER passed into either layer.
 */

import { onAppPause } from '../platform/lifecycle'
import { nativePlatform } from '../platform/platform'
import * as clientCache from './cache'
import { supabase } from './supabase'
import {
  applyUserSignal,
  clearUserModel,
  type ModelSignalInput,
  type SignalType,
  type UserTasteModel,
} from './algorithm/userModel'
import {
  DEFAULT_ALGORITHM_WEIGHTS,
  setActiveAlgorithmWeights,
  type AlgorithmWeights,
} from './algorithm/ranker'
import type { ContentFormat } from './algorithm/features'

export type TelemetrySurface =
  | 'for_you'
  | 'latest'
  | 'trending'
  | 'following'
  | 'my_college'
  | 'discover_posts'
  | 'reels'
  | 'people'
  | 'search'
  | 'profile'
  | 'pulse'

export type TelemetryTargetKind =
  | 'post'
  | 'reel'
  | 'poll'
  | 'confession'
  | 'profile'
  | 'topic'
  | 'search'
  | 'community'

export type DataConsentState = {
  personalizationEnabled: boolean
  trainingConsent: boolean
  consentVersion: string
  promptedAt: string | null
  consentedAt: string | null
  revokedAt: string | null
  updatedAt: string | null
  collectedSignalCount: number
}

export type BehavioralSignalEvent = {
  signalType: SignalType
  targetKind: TelemetryTargetKind
  targetId?: string | null
  topics?: string[]
  hashtags?: string[]
  authorKey?: string | null
  anonymous?: boolean
  format?: ContentFormat | null
  dwellMs?: number
  surface: TelemetrySurface
  context?: {
    position?: number
    hasMedia?: boolean
    sameCollege?: boolean
    followed?: boolean
    queryLen?: number
  }
}

type QueuedSignal = {
  signal_type: SignalType
  target_kind: TelemetryTargetKind
  target_id: string | null
  topics: string[]
  dwell_ms: number
  surface: TelemetrySurface
  context: Record<string, string | number | boolean>
}

const CONSENT_CACHE_KEY = 'algo:consent:v1'
const CONSENT_STORAGE_PREFIX = 'campus:consent:v1:'
const FLUSH_BATCH_SIZE = 15
const FLUSH_INTERVAL_MS = 15_000
const MAX_QUEUE_LEN = 80

const defaultConsent = (): DataConsentState => ({
  personalizationEnabled: true,
  trainingConsent: false,
  consentVersion: 'v1',
  promptedAt: null,
  consentedAt: null,
  revokedAt: null,
  updatedAt: null,
  collectedSignalCount: 0,
})

const consentCache = new Map<string, DataConsentState>()
const listeners = new Set<(scope: string, state: DataConsentState) => void>()
const signalQueue: QueuedSignal[] = []
let activeScope = 'anon'
let flushTimer: ReturnType<typeof setTimeout> | null = null
let pauseHookRegistered = false
let flushing = false

function readLocalConsent(scope: string): DataConsentState | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(CONSENT_STORAGE_PREFIX + scope)
    if (!raw) return null
    return JSON.parse(raw) as DataConsentState
  } catch {
    return null
  }
}

function writeLocalConsent(scope: string, state: DataConsentState): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CONSENT_STORAGE_PREFIX + scope, JSON.stringify(state))
    }
  } catch {
    /* ignore storage quota failures */
  }
  void clientCache.set(CONSENT_CACHE_KEY, state, scope).catch(() => undefined)
}

function mapRpcConsent(raw: Record<string, unknown>): DataConsentState {
  return {
    personalizationEnabled: raw.personalization_enabled !== false,
    trainingConsent: Boolean(raw.training_consent),
    consentVersion: typeof raw.consent_version === 'string' ? raw.consent_version : 'v1',
    promptedAt: typeof raw.prompted_at === 'string' ? raw.prompted_at : null,
    consentedAt: typeof raw.consented_at === 'string' ? raw.consented_at : null,
    revokedAt: typeof raw.revoked_at === 'string' ? raw.revoked_at : null,
    updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : null,
    collectedSignalCount: typeof raw.collected_signal_count === 'number' ? raw.collected_signal_count : 0,
  }
}

function notifyConsent(scope: string, state: DataConsentState): void {
  consentCache.set(scope, state)
  writeLocalConsent(scope, state)
  for (const listener of listeners) {
    try { listener(scope, state) } catch { /* ignore listener errors */ }
  }
}

export function subscribeConsent(cb: (scope: string, state: DataConsentState) => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function setTelemetryScope(scope: string | null): void {
  const next = scope || 'anon'
  if (activeScope !== next) {
    signalQueue.length = 0
    activeScope = next
  }
  if (!pauseHookRegistered && typeof document !== 'undefined') {
    pauseHookRegistered = true
    onAppPause(() => {
      void flushTrainingSignals()
    })
  }
}

export function hasConsentDecision(state: DataConsentState | null | undefined): boolean {
  if (!state) return false
  return Boolean(state.promptedAt || state.consentedAt || state.revokedAt || state.updatedAt)
}

export function peekConsentState(scope = activeScope): DataConsentState {
  return consentCache.get(scope) ?? readLocalConsent(scope) ?? defaultConsent()
}

async function readStoredConsent(scope: string): Promise<DataConsentState | null> {
  const mem = consentCache.get(scope)
  if (hasConsentDecision(mem)) return mem!
  const ls = readLocalConsent(scope)
  if (hasConsentDecision(ls)) {
    consentCache.set(scope, ls!)
    return ls
  }
  try {
    const idb = await clientCache.get<DataConsentState>(CONSENT_CACHE_KEY, scope)
    const idbVal = idb?.value ?? null
    if (hasConsentDecision(idbVal)) {
      notifyConsent(scope, idbVal!)
      return idbVal
    }
  } catch {
    /* ignore IndexedDB read errors */
  }
  return null
}

export async function loadConsentState(scope = activeScope, forceServer = false): Promise<DataConsentState> {
  const local = await readStoredConsent(scope)
  if (!forceServer && local) {
    if (supabase && scope !== 'anon') {
      void refreshConsentFromServer(scope, local)
    }
    return local
  }
  if (!supabase || scope === 'anon') {
    const fallback = local ?? defaultConsent()
    consentCache.set(scope, fallback)
    return fallback
  }
  const server = await refreshConsentFromServer(scope, local)
  return server.state
}

async function refreshConsentFromServer(
  scope: string,
  knownLocal?: DataConsentState | null,
): Promise<{ state: DataConsentState; confirmedUnprompted: boolean }> {
  const local = knownLocal ?? await readStoredConsent(scope)
  if (!supabase || scope === 'anon') {
    return { state: local ?? defaultConsent(), confirmedUnprompted: false }
  }
  try {
    const { data: sess } = await supabase.auth.getSession()
    if (!sess?.session?.access_token) {
      return { state: local ?? peekConsentState(scope), confirmedUnprompted: false }
    }
    const { data, error } = await supabase.rpc('get_data_consent')
    if (error || !data || typeof data !== 'object') {
      // Transient boot/network error — preserve local state and do NOT claim server confirmed unprompted.
      return { state: local ?? peekConsentState(scope), confirmedUnprompted: false }
    }
    const mapped = mapRpcConsent(data as Record<string, unknown>)
    if (!hasConsentDecision(mapped)) {
      if (local && hasConsentDecision(local)) {
        // Never overwrite an already-saved local decision with empty server state; heal server instead.
        void Promise.resolve(
          supabase.rpc('set_data_consent', {
            p_personalization: local.personalizationEnabled,
            p_training: local.trainingConsent,
            p_version: local.consentVersion || 'v1',
          }),
        ).then(({ data: healed }) => {
          if (healed && typeof healed === 'object') {
            const healedMapped = mapRpcConsent(healed as Record<string, unknown>)
            if (hasConsentDecision(healedMapped)) notifyConsent(scope, healedMapped)
          }
        }).catch(() => undefined)
        return { state: local, confirmedUnprompted: false }
      }
      return { state: mapped, confirmedUnprompted: true }
    }
    notifyConsent(scope, mapped)
    return { state: mapped, confirmedUnprompted: false }
  } catch {
    return { state: local ?? peekConsentState(scope), confirmedUnprompted: false }
  }
}

/**
 * Authoritative consent check on app boot / refresh:
 * Only returns `shouldPrompt: true` when BOTH local caches (memory, localStorage,
 * IndexedDB) have no saved decision AND the server cleanly responds confirming
 * `user_data_consents` has never been set for this account.
 */
export async function checkShouldPromptConsent(
  scope = activeScope,
): Promise<{ state: DataConsentState; shouldPrompt: boolean }> {
  const local = await readStoredConsent(scope)
  if (local) {
    if (supabase && scope !== 'anon') {
      void refreshConsentFromServer(scope, local)
    }
    return { state: local, shouldPrompt: false }
  }
  const server = await refreshConsentFromServer(scope, null)
  return {
    state: server.state,
    shouldPrompt: server.confirmedUnprompted && !hasConsentDecision(server.state),
  }
}

export function saveLocalConsentFallback(
  personalizationEnabled: boolean,
  trainingConsent: boolean,
  scope = activeScope,
): DataConsentState {
  const prev = peekConsentState(scope)
  const now = new Date().toISOString()
  const next: DataConsentState = {
    personalizationEnabled,
    trainingConsent,
    consentVersion: 'v1',
    promptedAt: prev.promptedAt ?? now,
    consentedAt: trainingConsent ? (prev.consentedAt ?? now) : prev.consentedAt,
    revokedAt: !trainingConsent && prev.trainingConsent ? now : (trainingConsent ? null : prev.revokedAt),
    updatedAt: now,
    collectedSignalCount: prev.collectedSignalCount,
  }
  if (!trainingConsent) signalQueue.length = 0
  notifyConsent(scope, next)
  return next
}

export async function saveConsentState(
  personalizationEnabled: boolean,
  trainingConsent: boolean,
  scope = activeScope,
): Promise<DataConsentState> {
  const optimistic = saveLocalConsentFallback(personalizationEnabled, trainingConsent, scope)
  if (!supabase || scope === 'anon') return optimistic

  try {
    const { data, error } = await supabase.rpc('set_data_consent', {
      p_personalization: personalizationEnabled,
      p_training: trainingConsent,
      p_version: 'v1',
    })
    if (error) {
      // Migration 0075 might not be deployed yet — keep local preference cleanly
      return optimistic
    }
    if (data && typeof data === 'object') {
      const mapped = mapRpcConsent(data as Record<string, unknown>)
      const merged: DataConsentState = hasConsentDecision(mapped)
        ? mapped
        : { ...optimistic, collectedSignalCount: mapped.collectedSignalCount }
      notifyConsent(scope, merged)
      return merged
    }
  } catch {
    return optimistic
  }
  return optimistic
}

export async function deleteMyTrainingData(scope = activeScope): Promise<number> {
  signalQueue.length = 0
  let deleted = 0
  if (supabase && scope !== 'anon') {
    const { data, error } = await supabase.rpc('delete_my_training_data')
    if (error) throw error
    deleted = typeof data === 'number' ? data : 0
  }
  const prev = peekConsentState(scope)
  const now = new Date().toISOString()
  notifyConsent(scope, {
    ...prev,
    trainingConsent: false,
    revokedAt: now,
    updatedAt: now,
    collectedSignalCount: 0,
  })
  return deleted
}

export async function resetOnDevicePersonalization(scope = activeScope): Promise<void> {
  await clearUserModel(scope)
}

export async function clearTelemetryScope(userId: string): Promise<void> {
  signalQueue.length = 0
  consentCache.delete(userId)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(CONSENT_STORAGE_PREFIX + userId)
    }
  } catch {
    /* ignore */
  }
}

export function buildQueuedSignal(event: BehavioralSignalEvent, platform = nativePlatform): QueuedSignal {
  const isConfession = event.anonymous || event.targetKind === 'confession'
  const ctx: Record<string, string | number | boolean> = {
    platform: platform === 'android' ? 'android_app' : platform,
  }
  if (event.format) ctx.format = event.format
  if (typeof event.context?.position === 'number' && event.context.position >= 0) {
    ctx.position = Math.min(9999, Math.round(event.context.position))
  }
  if (typeof event.context?.hasMedia === 'boolean') ctx.hasMedia = event.context.hasMedia
  if (typeof event.context?.sameCollege === 'boolean') ctx.sameCollege = event.context.sameCollege
  if (typeof event.context?.followed === 'boolean') ctx.followed = event.context.followed
  if (typeof event.context?.queryLen === 'number') ctx.queryLen = Math.min(200, Math.max(0, event.context.queryLen))

  return {
    signal_type: event.signalType,
    target_kind: isConfession ? 'confession' : event.targetKind,
    target_id: event.targetId ? String(event.targetId).slice(0, 80) : null,
    topics: (event.topics ?? []).map(t => t.toLowerCase().trim()).filter(Boolean).slice(0, 8),
    dwell_ms: Math.max(0, Math.min(600_000, Math.round(event.dwellMs ?? 0))),
    surface: event.surface,
    context: ctx,
  }
}

function scheduleFlush(): void {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    void flushTrainingSignals()
  }, FLUSH_INTERVAL_MS)
}

/**
 * Record an interaction signal:
 *  - Updates on-device `UserTasteModel` immediately if `personalizationEnabled`.
 *  - Enqueues an anonymized training signal ONLY if `trainingConsent === true`.
 */
export function recordBehavioralSignal(
  event: BehavioralSignalEvent,
  scope = activeScope,
): UserTasteModel | null {
  const consent = peekConsentState(scope)
  let updatedModel: UserTasteModel | null = null

  if (consent.personalizationEnabled) {
    const modelInput: ModelSignalInput = {
      signalType: event.signalType,
      targetId: event.targetId,
      topics: event.topics,
      hashtags: event.hashtags,
      authorKey: event.anonymous ? null : event.authorKey,
      anonymous: Boolean(event.anonymous || event.targetKind === 'confession'),
      format: event.format ?? null,
      dwellMs: event.dwellMs,
    }
    updatedModel = applyUserSignal(scope, modelInput)
  }

  if (consent.trainingConsent && scope !== 'anon' && supabase) {
    signalQueue.push(buildQueuedSignal(event))
    if (signalQueue.length > MAX_QUEUE_LEN) {
      signalQueue.splice(0, signalQueue.length - MAX_QUEUE_LEN)
    }
    if (signalQueue.length >= FLUSH_BATCH_SIZE) {
      void flushTrainingSignals(scope)
    } else {
      scheduleFlush()
    }
  }

  return updatedModel
}

export async function flushTrainingSignals(scope = activeScope): Promise<number> {
  if (flushing || !supabase || scope === 'anon' || signalQueue.length === 0) return 0
  const consent = peekConsentState(scope)
  if (!consent.trainingConsent) {
    signalQueue.length = 0
    return 0
  }

  flushing = true
  const batch = signalQueue.splice(0, 35)
  try {
    const { data, error } = await supabase.rpc('log_training_signals_batch', {
      p_signals: batch,
    })
    if (error) {
      // Drop gracefully rather than hoarding failed queues forever
      return 0
    }
    const inserted = typeof data === 'number' ? data : batch.length
    if (inserted > 0) {
      const prev = peekConsentState(scope)
      notifyConsent(scope, {
        ...prev,
        collectedSignalCount: prev.collectedSignalCount + inserted,
      })
    }
    if (signalQueue.length > 0) scheduleFlush()
    return inserted
  } catch {
    return 0
  } finally {
    flushing = false
  }
}

export function getQueuedSignalCount(): number {
  return signalQueue.length
}

/* -------------------------------------------------------------------------- */
/* Remote algorithm weight config + staff training dataset + user export      */
/* -------------------------------------------------------------------------- */

export type RemoteAlgorithmConfig = AlgorithmWeights & {
  retention_days: number
  updated_at?: string | null
}

const ALGO_CFG_KEY = 'algo:remote_config:v1'

export function peekAlgorithmConfig(): RemoteAlgorithmConfig {
  const cached = clientCache.peek<RemoteAlgorithmConfig>(ALGO_CFG_KEY, 'public')
  if (cached?.value) {
    setActiveAlgorithmWeights(cached.value)
    return cached.value
  }
  return { ...DEFAULT_ALGORITHM_WEIGHTS, retention_days: 180 }
}

export async function loadAlgorithmConfig(): Promise<RemoteAlgorithmConfig> {
  const fallback: RemoteAlgorithmConfig = { ...DEFAULT_ALGORITHM_WEIGHTS, retention_days: 180 }
  if (!supabase) return fallback
  try {
    const cfg = await clientCache.cached<RemoteAlgorithmConfig>(ALGO_CFG_KEY, async () => {
      const { data, error } = await supabase!.rpc('get_algorithm_config')
      if (error || !data || typeof data !== 'object') return fallback
      return { ...fallback, ...(data as Partial<RemoteAlgorithmConfig>) }
    }, { ttlMs: 5 * 60_000, maxAgeMs: 24 * 60 * 60_000, scope: 'public' })
    setActiveAlgorithmWeights(cfg)
    return cfg
  } catch {
    return peekAlgorithmConfig()
  }
}

export async function adminSetAlgorithmConfig(weights: Partial<RemoteAlgorithmConfig>): Promise<RemoteAlgorithmConfig> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('admin_set_algorithm_config', { p_weights: weights })
  if (error) throw error
  const updated = { ...DEFAULT_ALGORITHM_WEIGHTS, retention_days: 180, ...(data as Partial<RemoteAlgorithmConfig>) }
  setActiveAlgorithmWeights(updated)
  await clientCache.set(ALGO_CFG_KEY, updated, 'public').catch(() => undefined)
  return updated
}

export type TrainingDatasetStats = {
  consented_users: number
  personalization_enabled_users: number
  total_signals: number
  signals_last_24h: number
  by_signal: Record<string, number>
  by_surface: Record<string, number>
}

export async function adminTrainingDatasetStats(): Promise<TrainingDatasetStats> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('admin_training_dataset_stats')
  if (error) throw error
  return data as TrainingDatasetStats
}

export async function adminExportTrainingSignals(limit = 2000): Promise<Record<string, unknown>[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('admin_export_training_signals', {
    p_limit: limit,
    p_since: null,
  })
  if (error) throw error
  return (data ?? []) as Record<string, unknown>[]
}

export async function adminPruneTrainingSignals(retentionDays?: number): Promise<number> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('prune_old_training_signals', {
    p_retention_days: retentionDays ?? null,
  })
  if (error) throw error
  return typeof data === 'number' ? data : 0
}

export async function exportMyAccountData(): Promise<Record<string, unknown>> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('export_my_account_data')
  if (error) throw error
  return (data ?? {}) as Record<string, unknown>
}

