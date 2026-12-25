/**
 * Release-aware What's New update detection & persistence state machine.
 *
 * Detects activated APK updates, activated Android OTA JS/web bundles, and
 * web build changes without relying solely on static package.json versions,
 * while strictly suppressing auto-interruptions on fresh installs or staged
 * (not-yet-active) OTA bundles.
 */

import type { InstalledAndroidVersion } from '../platform/appUpdater'
import { isPaymentsEnabled } from './monetization'
import { isMarketplaceMediaEnabled } from './marketplace'
import {
  getLatestWhatsNewRelease,
  type TourEligibilityContext,
  type WhatsNewRelease,
} from './whatsNewReleases'

export const WHATS_NEW_STORAGE_PREFIX = 'campus.whats_new.v1'
export const WHATS_NEW_SESSION_DISMISS_KEY = 'campus.whats_new.session_dismissed.v1'
export const POSTPONE_COOLDOWN_MS = 12 * 60 * 60 * 1000
export const MAX_POSTPONES = 3
export const EXISTING_USER_ACCOUNT_AGE_MS = 10 * 60 * 1000

export type WhatsNewReleaseStatus =
  | 'unseen'
  | 'postponed'
  | 'in_progress'
  | 'completed'
  | 'skipped'

export interface WhatsNewReleaseRecord {
  status: WhatsNewReleaseStatus
  postponedAt?: number
  postponeCount?: number
  completedAt?: number
  skippedAt?: number
  lastStepId?: string | null
  lastStepIndex?: number
  updatedAt: number
}

export interface WhatsNewScopedState {
  lastSeenRuntimeKey: string | null
  lastActiveReleaseId: string | null
  releases: Record<string, WhatsNewReleaseRecord>
}

export interface ActiveRuntimeIdentity {
  platform: 'android' | 'web'
  nativeVersionCode: number
  nativeVersionName: string
  runningOtaBundleCode: number
  runningOtaBundleVersion: string
  stagedOtaBundleCode: number
  effectiveBuildCode: number
  effectiveVersionLabel: string
  /** Unique identifier of the currently EXECUTING bundle (never staged OTA). */
  runtimeBundleKey: string
  releaseId: string
}

export interface WhatsNewEvaluationInput {
  runtime: ActiveRuntimeIdentity
  release?: WhatsNewRelease
  userId?: string | null
  userCreatedAt?: string | null
  isBlockedUi?: boolean
  sessionDismissed?: boolean
  storage?: Storage | null
  now?: number
}

export type WhatsNewEvaluationDecision =
  | {
      kind: 'none'
      reason:
        | 'blocked_ui'
        | 'already_resolved'
        | 'session_postponed'
        | 'postpone_cooldown'
        | 'postpone_limit_reached'
        | 'fresh_install_baseline'
    }
  | {
      kind: 'welcome'
      reason:
        | 'upgraded_runtime'
        | 'existing_user_major_upgrade'
        | 'postpone_cooldown_elapsed'
      release: WhatsNewRelease
    }
  | {
      kind: 'resume_tour'
      reason: 'interrupted_walkthrough'
      release: WhatsNewRelease
      stepId: string | null
      stepIndex: number
    }

const LEGACY_FOOTPRINT_KEYS = [
  'campus-seen-welcome',
  'campus-android-boot-checked',
  'campus-android-update-last-check',
  'campus.app.preferences.v1',
] as const

function defaultLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export function buildTourEligibilityContext(opts: {
  isAuthenticated: boolean
  configured: boolean
}): TourEligibilityContext {
  return {
    isAuthenticated: opts.isAuthenticated,
    configured: opts.configured,
    marketplaceMediaEnabled: isMarketplaceMediaEnabled(),
    paymentsEnabled: isPaymentsEnabled(),
    careerResumeDownloadsReady: false,
  }
}

export function getBundledAppVersionLabel(): string {
  try {
    if (typeof __CAMPUS_APP_VERSION__ === 'string' && __CAMPUS_APP_VERSION__.trim()) {
      return __CAMPUS_APP_VERSION__.trim()
    }
  } catch {
    /* ignore in Node tsx tests */
  }
  return getLatestWhatsNewRelease().versionLabel
}

/**
 * Resolves the active bundle identity across:
 * 1) Native Android APK vs actually-running OTA bundle (never staged OTA),
 * 2) Web/PWA builds stamped via Vite + active release catalog ID.
 */
export function resolveActiveRuntimeIdentity(opts?: {
  androidVersion?: InstalledAndroidVersion | null
  webBuildVersion?: string | null
  releaseId?: string
}): ActiveRuntimeIdentity {
  const releaseId = opts?.releaseId || getLatestWhatsNewRelease().releaseId
  const av = opts?.androidVersion ?? null
  if (av && av.versionCode > 0) {
    const runningOtaCode = Number(av.runningOtaBundleCode ?? 0) || 0
    const runningOtaVersion = (av.runningOtaBundleVersion ?? '').trim()
    const stagedOtaCode = Number(av.stagedOtaBundleCode ?? 0) || 0
    const otaActive = runningOtaCode > av.versionCode
    const effectiveBuildCode = otaActive ? runningOtaCode : av.versionCode
    const effectiveVersionLabel = otaActive
      ? (runningOtaVersion || `${av.versionName || av.versionCode}+ota.${runningOtaCode}`)
      : (av.versionName?.trim() || `build ${av.versionCode}`)
    const runtimeBundleKey = otaActive
      ? `android:ota:${runningOtaCode}:${effectiveVersionLabel}`
      : `android:apk:${av.versionCode}:${av.versionName?.trim() || av.versionCode}`
    return {
      platform: 'android',
      nativeVersionCode: av.versionCode,
      nativeVersionName: av.versionName || String(av.versionCode),
      runningOtaBundleCode: runningOtaCode,
      runningOtaBundleVersion: runningOtaVersion,
      stagedOtaBundleCode: stagedOtaCode,
      effectiveBuildCode,
      effectiveVersionLabel,
      runtimeBundleKey,
      releaseId,
    }
  }

  const webVer = (opts?.webBuildVersion ?? getBundledAppVersionLabel()).trim() || releaseId
  return {
    platform: 'web',
    nativeVersionCode: 0,
    nativeVersionName: '',
    runningOtaBundleCode: 0,
    runningOtaBundleVersion: '',
    stagedOtaBundleCode: 0,
    effectiveBuildCode: 0,
    effectiveVersionLabel: webVer,
    runtimeBundleKey: `web:${releaseId}:${webVer}`,
    releaseId,
  }
}

export function scopeKeyForUser(userId?: string | null): string {
  const cleaned = typeof userId === 'string' ? userId.trim() : ''
  return `${WHATS_NEW_STORAGE_PREFIX}:${cleaned || 'guest'}`
}

function emptyScopedState(): WhatsNewScopedState {
  return {
    lastSeenRuntimeKey: null,
    lastActiveReleaseId: null,
    releases: {},
  }
}

export function readWhatsNewState(
  userId?: string | null,
  storage: Storage | null = defaultLocalStorage(),
): WhatsNewScopedState {
  if (!storage) return emptyScopedState()
  try {
    const raw = storage.getItem(scopeKeyForUser(userId))
    if (!raw) return emptyScopedState()
    const parsed = JSON.parse(raw) as Partial<WhatsNewScopedState>
    const releases: Record<string, WhatsNewReleaseRecord> = {}
    if (parsed.releases && typeof parsed.releases === 'object') {
      for (const [k, v] of Object.entries(parsed.releases)) {
        if (!v || typeof v !== 'object') continue
        const rec = v as Partial<WhatsNewReleaseRecord>
        const status = rec.status
        if (
          status === 'unseen'
          || status === 'postponed'
          || status === 'in_progress'
          || status === 'completed'
          || status === 'skipped'
        ) {
          releases[k] = {
            status,
            postponedAt: typeof rec.postponedAt === 'number' ? rec.postponedAt : undefined,
            postponeCount: typeof rec.postponeCount === 'number' ? rec.postponeCount : undefined,
            completedAt: typeof rec.completedAt === 'number' ? rec.completedAt : undefined,
            skippedAt: typeof rec.skippedAt === 'number' ? rec.skippedAt : undefined,
            lastStepId: typeof rec.lastStepId === 'string' ? rec.lastStepId : null,
            lastStepIndex: typeof rec.lastStepIndex === 'number' ? rec.lastStepIndex : undefined,
            updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
          }
        }
      }
    }
    return {
      lastSeenRuntimeKey: typeof parsed.lastSeenRuntimeKey === 'string' ? parsed.lastSeenRuntimeKey : null,
      lastActiveReleaseId: typeof parsed.lastActiveReleaseId === 'string' ? parsed.lastActiveReleaseId : null,
      releases,
    }
  } catch {
    return emptyScopedState()
  }
}

export function writeWhatsNewState(
  state: WhatsNewScopedState,
  userId?: string | null,
  storage: Storage | null = defaultLocalStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(scopeKeyForUser(userId), JSON.stringify(state))
  } catch {
    /* ignore storage quota failures */
  }
}

/**
 * Distinguishes an existing CAMPUS user receiving their first What's-New-enabled
 * upgrade from a brand-new fresh install.
 */
export function hasPriorCampusFootprint(opts: {
  storage?: Storage | null
  userCreatedAt?: string | null
  now?: number
}): boolean {
  const storage = opts.storage === undefined ? defaultLocalStorage() : opts.storage
  const now = opts.now ?? Date.now()
  if (opts.userCreatedAt) {
    const createdMs = Date.parse(opts.userCreatedAt)
    if (Number.isFinite(createdMs) && now - createdMs > EXISTING_USER_ACCOUNT_AGE_MS) {
      return true
    }
  }
  if (!storage) return false
  try {
    for (const key of LEGACY_FOOTPRINT_KEYS) {
      if (storage.getItem(key)) return true
    }
    const guestRaw = storage.getItem(scopeKeyForUser(null))
    if (guestRaw) {
      const guestParsed = JSON.parse(guestRaw) as Partial<WhatsNewScopedState>
      if (guestParsed.lastSeenRuntimeKey || guestParsed.lastActiveReleaseId) return true
    }
  } catch {
    /* ignore parse issues */
  }
  return false
}

export function evaluateWhatsNewAutoTrigger(input: WhatsNewEvaluationInput): WhatsNewEvaluationDecision {
  const release = input.release ?? getLatestWhatsNewRelease()
  if (input.isBlockedUi) {
    return { kind: 'none', reason: 'blocked_ui' }
  }

  const now = input.now ?? Date.now()
  const storage = input.storage === undefined ? defaultLocalStorage() : input.storage
  const state = readWhatsNewState(input.userId, storage)
  const record = state.releases[release.releaseId]

  if (record) {
    if (record.status === 'completed' || record.status === 'skipped') {
      return { kind: 'none', reason: 'already_resolved' }
    }
    if (record.status === 'in_progress') {
      return {
        kind: 'resume_tour',
        reason: 'interrupted_walkthrough',
        release,
        stepId: record.lastStepId ?? null,
        stepIndex: Math.max(0, record.lastStepIndex ?? 0),
      }
    }
    if (record.status === 'postponed') {
      if (input.sessionDismissed) {
        return { kind: 'none', reason: 'session_postponed' }
      }
      const count = record.postponeCount ?? 0
      if (count >= MAX_POSTPONES) {
        return { kind: 'none', reason: 'postpone_limit_reached' }
      }
      const elapsed = now - (record.postponedAt ?? 0)
      if (elapsed < POSTPONE_COOLDOWN_MS) {
        return { kind: 'none', reason: 'postpone_cooldown' }
      }
      return { kind: 'welcome', reason: 'postpone_cooldown_elapsed', release }
    }
  }

  // No resolved/active record yet for `release.releaseId`
  const runtimeChanged = Boolean(
    (state.lastSeenRuntimeKey && state.lastSeenRuntimeKey !== input.runtime.runtimeBundleKey)
    || (state.lastActiveReleaseId && state.lastActiveReleaseId !== release.releaseId),
  )

  if (runtimeChanged) {
    if (input.sessionDismissed) {
      return { kind: 'none', reason: 'session_postponed' }
    }
    return { kind: 'welcome', reason: 'upgraded_runtime', release }
  }

  const existingUser = hasPriorCampusFootprint({
    storage,
    userCreatedAt: input.userCreatedAt,
    now,
  })

  if (existingUser) {
    if (input.sessionDismissed) {
      return { kind: 'none', reason: 'session_postponed' }
    }
    return { kind: 'welcome', reason: 'existing_user_major_upgrade', release }
  }

  // Truly fresh installation: stamp baseline version silently so new users are not
  // ambushed right after onboarding/welcome, while future releases trigger automatically
  // and this release stays accessible anytime in Settings -> What's New.
  if (!state.lastSeenRuntimeKey) {
    writeWhatsNewState(
      {
        lastSeenRuntimeKey: input.runtime.runtimeBundleKey,
        lastActiveReleaseId: release.releaseId,
        releases: {
          ...state.releases,
          [release.releaseId]: {
            status: 'completed',
            completedAt: now,
            updatedAt: now,
          },
        },
      },
      input.userId,
      storage,
    )
  }

  return { kind: 'none', reason: 'fresh_install_baseline' }
}

export function markReleasePostponed(opts: {
  releaseId: string
  runtime: ActiveRuntimeIdentity
  userId?: string | null
  storage?: Storage | null
  now?: number
}): WhatsNewScopedState {
  const now = opts.now ?? Date.now()
  const storage = opts.storage === undefined ? defaultLocalStorage() : opts.storage
  const state = readWhatsNewState(opts.userId, storage)
  const prev = state.releases[opts.releaseId]
  const nextCount = (prev?.postponeCount ?? 0) + 1
  const next: WhatsNewScopedState = {
    lastSeenRuntimeKey: opts.runtime.runtimeBundleKey,
    lastActiveReleaseId: opts.releaseId,
    releases: {
      ...state.releases,
      [opts.releaseId]: {
        status: nextCount >= MAX_POSTPONES ? 'skipped' : 'postponed',
        postponedAt: now,
        postponeCount: nextCount,
        ...(nextCount >= MAX_POSTPONES ? { skippedAt: now } : {}),
        updatedAt: now,
      },
    },
  }
  writeWhatsNewState(next, opts.userId, storage)
  return next
}

export function markReleaseInProgress(opts: {
  releaseId: string
  runtime: ActiveRuntimeIdentity
  stepId: string | null
  stepIndex: number
  userId?: string | null
  storage?: Storage | null
  now?: number
}): WhatsNewScopedState {
  const now = opts.now ?? Date.now()
  const storage = opts.storage === undefined ? defaultLocalStorage() : opts.storage
  const state = readWhatsNewState(opts.userId, storage)
  const prev = state.releases[opts.releaseId]
  const next: WhatsNewScopedState = {
    lastSeenRuntimeKey: opts.runtime.runtimeBundleKey,
    lastActiveReleaseId: opts.releaseId,
    releases: {
      ...state.releases,
      [opts.releaseId]: {
        ...prev,
        status: 'in_progress',
        lastStepId: opts.stepId,
        lastStepIndex: Math.max(0, opts.stepIndex),
        updatedAt: now,
      },
    },
  }
  writeWhatsNewState(next, opts.userId, storage)
  return next
}

export function markReleaseCompleted(opts: {
  releaseId: string
  runtime: ActiveRuntimeIdentity
  userId?: string | null
  storage?: Storage | null
  now?: number
}): WhatsNewScopedState {
  const now = opts.now ?? Date.now()
  const storage = opts.storage === undefined ? defaultLocalStorage() : opts.storage
  const state = readWhatsNewState(opts.userId, storage)
  const prev = state.releases[opts.releaseId]
  const next: WhatsNewScopedState = {
    lastSeenRuntimeKey: opts.runtime.runtimeBundleKey,
    lastActiveReleaseId: opts.releaseId,
    releases: {
      ...state.releases,
      [opts.releaseId]: {
        ...prev,
        status: 'completed',
        completedAt: now,
        lastStepId: null,
        lastStepIndex: undefined,
        updatedAt: now,
      },
    },
  }
  writeWhatsNewState(next, opts.userId, storage)
  return next
}

export function markReleaseSkipped(opts: {
  releaseId: string
  runtime: ActiveRuntimeIdentity
  userId?: string | null
  storage?: Storage | null
  now?: number
}): WhatsNewScopedState {
  const now = opts.now ?? Date.now()
  const storage = opts.storage === undefined ? defaultLocalStorage() : opts.storage
  const state = readWhatsNewState(opts.userId, storage)
  const prev = state.releases[opts.releaseId]
  const next: WhatsNewScopedState = {
    lastSeenRuntimeKey: opts.runtime.runtimeBundleKey,
    lastActiveReleaseId: opts.releaseId,
    releases: {
      ...state.releases,
      [opts.releaseId]: {
        ...prev,
        status: 'skipped',
        skippedAt: now,
        lastStepId: null,
        lastStepIndex: undefined,
        updatedAt: now,
      },
    },
  }
  writeWhatsNewState(next, opts.userId, storage)
  return next
}
