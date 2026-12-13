import test from 'node:test'
import assert from 'node:assert/strict'
import {
  INITIAL_PUSH_PROMPT_STATE,
  nextPushPromptCooldownMs,
  PUSH_PROMPT_STORAGE_KEY,
  readPushPromptState,
  recordPushPromptDismissal,
  resetPushPromptSchedule,
  shouldAutoReconcilePush,
  shouldShowNativePushPrompt,
  writePushPromptState,
} from './nativePushSchedule'

const DAY_MS = 24 * 60 * 60 * 1000

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(key: string) { return map.get(key) ?? null },
    key(index: number) { return Array.from(map.keys())[index] ?? null },
    removeItem(key: string) { map.delete(key) },
    setItem(key: string, value: string) { map.set(key, value) },
  }
}

test('shouldAutoReconcilePush auto-links whenever OS permission is granted unless user paused', () => {
  assert.equal(shouldAutoReconcilePush({ isNative: true, osPermission: 'granted', userPaused: false }), true)
  assert.equal(shouldAutoReconcilePush({ isNative: true, osPermission: 'granted', userPaused: true }), false)
  assert.equal(shouldAutoReconcilePush({ isNative: true, osPermission: 'prompt', userPaused: false }), false)
  assert.equal(shouldAutoReconcilePush({ isNative: true, osPermission: 'denied', userPaused: false }), false)
  assert.equal(shouldAutoReconcilePush({ isNative: false, osPermission: 'granted', userPaused: false }), false)
})

test('nextPushPromptCooldownMs uses non-irritating escalating backoff schedule', () => {
  assert.equal(nextPushPromptCooldownMs(0, 'prompt'), 0)
  assert.equal(nextPushPromptCooldownMs(1, 'prompt'), 1 * DAY_MS)
  assert.equal(nextPushPromptCooldownMs(2, 'prompt'), 3 * DAY_MS)
  assert.equal(nextPushPromptCooldownMs(3, 'prompt'), 7 * DAY_MS)
  assert.equal(nextPushPromptCooldownMs(4, 'prompt'), 14 * DAY_MS)

  assert.equal(nextPushPromptCooldownMs(0, 'denied'), 0)
  assert.equal(nextPushPromptCooldownMs(1, 'denied'), 3 * DAY_MS)
  assert.equal(nextPushPromptCooldownMs(2, 'denied'), 7 * DAY_MS)
  assert.equal(nextPushPromptCooldownMs(3, 'denied'), 14 * DAY_MS)
})

test('shouldShowNativePushPrompt enforces native session, modals, pause, mute, and cooldowns', () => {
  const base = {
    isNative: true,
    isSignedIn: true,
    userPaused: false,
    osPermission: 'prompt' as const,
    blockingModalOpen: false,
    state: INITIAL_PUSH_PROMPT_STATE,
    nowMs: 1_000_000_000_000,
  }

  assert.equal(shouldShowNativePushPrompt(base), true)
  assert.equal(shouldShowNativePushPrompt({ ...base, isNative: false }), false)
  assert.equal(shouldShowNativePushPrompt({ ...base, isSignedIn: false }), false)
  assert.equal(shouldShowNativePushPrompt({ ...base, userPaused: true }), false)
  assert.equal(shouldShowNativePushPrompt({ ...base, blockingModalOpen: true }), false)
  assert.equal(shouldShowNativePushPrompt({ ...base, osPermission: 'granted' }), false)

  // First decline snoozes for 24h
  const afterFirst = recordPushPromptDismissal(INITIAL_PUSH_PROMPT_STATE, base.nowMs, false)
  assert.equal(
    shouldShowNativePushPrompt({ ...base, state: afterFirst, nowMs: base.nowMs + 23 * 60 * 60 * 1000 }),
    false,
  )
  assert.equal(
    shouldShowNativePushPrompt({ ...base, state: afterFirst, nowMs: base.nowMs + DAY_MS }),
    true,
  )

  // Second decline snoozes for 3 days
  const afterSecond = recordPushPromptDismissal(afterFirst, base.nowMs + DAY_MS, false)
  assert.equal(
    shouldShowNativePushPrompt({ ...base, state: afterSecond, nowMs: base.nowMs + DAY_MS + 2 * DAY_MS }),
    false,
  )
  assert.equal(
    shouldShowNativePushPrompt({ ...base, state: afterSecond, nowMs: base.nowMs + DAY_MS + 3 * DAY_MS }),
    true,
  )

  // Permanent mute never shows again
  const muted = recordPushPromptDismissal(afterSecond, base.nowMs, true)
  assert.equal(
    shouldShowNativePushPrompt({ ...base, state: muted, nowMs: base.nowMs + 365 * DAY_MS }),
    false,
  )
})

test('storage round-trip persists and resets push prompt schedule cleanly', () => {
  const storage = makeMemoryStorage()
  assert.deepEqual(readPushPromptState(storage), INITIAL_PUSH_PROMPT_STATE)

  const dismissed = recordPushPromptDismissal(INITIAL_PUSH_PROMPT_STATE, 123456789, false)
  writePushPromptState(dismissed, storage)
  assert.ok(storage.getItem(PUSH_PROMPT_STORAGE_KEY))
  assert.deepEqual(readPushPromptState(storage), dismissed)

  resetPushPromptSchedule(storage)
  assert.deepEqual(readPushPromptState(storage), INITIAL_PUSH_PROMPT_STATE)
})
