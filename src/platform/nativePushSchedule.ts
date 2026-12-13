/**
 * Instagram-style push notification prompt scheduler & permission auto-sync helpers.
 * Pure functions + lightweight localStorage state, safe to run & unit-test in Node or WebView.
 */

export const PUSH_PROMPT_STORAGE_KEY = 'campus-native-push-prompt-v1'

export type NativePermissionState = 'granted' | 'denied' | 'prompt'

export type PushPromptState = {
  dismissals: number
  lastPromptAt: number
  mutedForever: boolean
}

export const INITIAL_PUSH_PROMPT_STATE: PushPromptState = {
  dismissals: 0,
  lastPromptAt: 0,
  mutedForever: false,
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/**
 * Escalating cooldown schedule matching industry social apps (non-irritating):
 * - First prompt: immediate on launch settle (0 ms) when OS state is 'prompt'
 * - After 1st decline ("Not now"): wait 24 hours
 * - After 2nd decline: wait 3 days
 * - After 3rd decline: wait 7 days
 * - After 4th+ decline (or when OS blocked): wait 14 days (unless muted forever)
 */
export function nextPushPromptCooldownMs(
  dismissals: number,
  osPermission: Exclude<NativePermissionState, 'granted'>,
): number {
  const effectiveCount = Math.max(0, Math.floor(dismissals))
  if (osPermission === 'denied') {
    if (effectiveCount <= 0) return 0
    if (effectiveCount === 1) return 3 * DAY_MS
    if (effectiveCount === 2) return 7 * DAY_MS
    return 14 * DAY_MS
  }
  if (effectiveCount === 0) return 0
  if (effectiveCount === 1) return DAY_MS
  if (effectiveCount === 2) return 3 * DAY_MS
  if (effectiveCount === 3) return 7 * DAY_MS
  return 14 * DAY_MS
}

export function shouldAutoReconcilePush(input: {
  isNative: boolean
  osPermission: NativePermissionState
  userPaused: boolean
}): boolean {
  return input.isNative && input.osPermission === 'granted' && !input.userPaused
}

export function shouldShowNativePushPrompt(input: {
  isNative: boolean
  isSignedIn: boolean
  userPaused: boolean
  osPermission: NativePermissionState
  blockingModalOpen: boolean
  state: PushPromptState
  nowMs: number
}): boolean {
  if (!input.isNative || !input.isSignedIn) return false
  if (input.blockingModalOpen) return false
  if (input.userPaused) return false
  if (input.osPermission === 'granted') return false
  if (input.state.mutedForever) return false

  if (input.state.dismissals <= 0 || input.state.lastPromptAt <= 0) {
    return true
  }
  const cooldownMs = nextPushPromptCooldownMs(input.state.dismissals, input.osPermission)
  return input.nowMs - input.state.lastPromptAt >= cooldownMs
}

export function recordPushPromptDismissal(
  state: PushPromptState,
  nowMs: number,
  muteForever = false,
): PushPromptState {
  return {
    dismissals: Math.max(0, state.dismissals) + 1,
    lastPromptAt: nowMs,
    mutedForever: Boolean(muteForever) || state.mutedForever,
  }
}

export function readPushPromptState(storage: Storage | null = defaultStorage()): PushPromptState {
  if (!storage) return { ...INITIAL_PUSH_PROMPT_STATE }
  try {
    const raw = storage.getItem(PUSH_PROMPT_STORAGE_KEY)
    if (!raw) return { ...INITIAL_PUSH_PROMPT_STATE }
    const parsed = JSON.parse(raw) as Partial<PushPromptState>
    return {
      dismissals: typeof parsed.dismissals === 'number' && parsed.dismissals >= 0 ? parsed.dismissals : 0,
      lastPromptAt: typeof parsed.lastPromptAt === 'number' && parsed.lastPromptAt >= 0 ? parsed.lastPromptAt : 0,
      mutedForever: Boolean(parsed.mutedForever),
    }
  } catch {
    return { ...INITIAL_PUSH_PROMPT_STATE }
  }
}

export function writePushPromptState(state: PushPromptState, storage: Storage | null = defaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(PUSH_PROMPT_STORAGE_KEY, JSON.stringify(state))
  } catch {
    /* ignore storage quota failures */
  }
}

export function resetPushPromptSchedule(storage: Storage | null = defaultStorage()): void {
  if (!storage) return
  try {
    storage.removeItem(PUSH_PROMPT_STORAGE_KEY)
  } catch {
    /* ignore */
  }
}

function defaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}
