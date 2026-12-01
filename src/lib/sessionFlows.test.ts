import test from 'node:test'
import assert from 'node:assert/strict'
import * as navHistory from './navHistory'
import * as clientCache from './cache'
import { enqueueOutboxAction, flushOutbox, initOutboxSync, readOutbox } from './offlineOutbox'
import { mergeAttemptsWithOutbox, readQuizDraft, saveQuizDraft, clearQuizDraft } from './pulse/localState'
import { isSaved, savedStoreBindUser, toggleSaved } from './bookmarks'

function createMockWindow() {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const historyStack: unknown[] = [{ initial: true }]
  let historyIdx = 0
  const storage = new Map<string, string>()

  const mockWindow = {
    location: { hash: '' },
    navigator: { onLine: true },
    history: {
      get state() {
        return historyStack[historyIdx]
      },
      replaceState(state: unknown) {
        historyStack[historyIdx] = state
      },
      pushState(state: unknown) {
        historyStack.splice(historyIdx + 1)
        historyStack.push(state)
        historyIdx = historyStack.length - 1
      },
      back() {
        if (historyIdx > 0) {
          historyIdx -= 1
          const state = historyStack[historyIdx]
          for (const cb of listeners.get('popstate') ?? []) cb({ state })
        }
      },
    },
    addEventListener(type: string, cb: (event: unknown) => void) {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(cb)
    },
    removeEventListener(type: string, cb: (event: unknown) => void) {
      listeners.get(type)?.delete(cb)
    },
    setTimeout,
    clearTimeout,
  }

  for (const [key, val] of Object.entries({
    window: mockWindow,
    navigator: mockWindow.navigator,
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v) },
      removeItem: (k: string) => { storage.delete(k) },
    },
    document: {
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
    },
  })) {
    Object.defineProperty(globalThis, key, { value: val, configurable: true, writable: true })
  }
  return mockWindow
}

test('navHistory closes stacked overlays one by one on popstate', () => {
  const mockWin = createMockWindow()
  navHistory.initNavHistory({ nav: 'Home' }, { onView: () => {} })

  const closed: string[] = []
  navHistory.openOverlayEntry(() => closed.push('first'))
  navHistory.openOverlayEntry(() => closed.push('second'))

  // First Back pops from second overlay down to first overlay's entry.
  mockWin.history.back()
  assert.deepEqual(closed, ['second'])

  // Second Back pops from first overlay down to the base view entry.
  mockWin.history.back()
  assert.deepEqual(closed, ['second', 'first'])
})

test('clientCache clearScope prevents stale in-flight revalidation from resurrecting data', async () => {
  createMockWindow()
  let resolveSlow!: (v: { user: string }) => void
  const slowPromise = new Promise<{ user: string }>(resolve => { resolveSlow = resolve })

  const inflight = clientCache.cached('profile:view', () => slowPromise, { scope: 'user-a' })
  await clientCache.clearScope('user-a')
  resolveSlow({ user: 'user-a-stale' })

  const val = await inflight
  assert.deepEqual(val, { user: 'user-a-stale' })
  const peeked = clientCache.peek<{ user: string }>('profile:view', 'user-a')
  assert.equal(peeked, null)
})

test('flushOutbox preserves actions enqueued concurrently while flushing', async () => {
  createMockWindow()
  let releaseFlush!: () => void
  const gate = new Promise<void>(resolve => { releaseFlush = resolve })

  const stop = initOutboxSync('user-1', async action => {
    if (action.key === 'like:p1') await gate
  })

  await enqueueOutboxAction({
    key: 'like:p1',
    kind: 'like',
    userId: 'user-1',
    postId: 'p1',
    liked: true,
    queuedAt: 100,
  })

  const flushingPromise = flushOutbox('user-1')
  // Wait microtasks so flushOutbox reaches the in-flight handler.
  await new Promise(r => setTimeout(r, 10))

  // While p1 is awaiting network, user toggles p2 offline/in-flight.
  await enqueueOutboxAction({
    key: 'like:p2',
    kind: 'like',
    userId: 'user-1',
    postId: 'p2',
    liked: true,
    queuedAt: 200,
  })

  releaseFlush()
  const count = await flushingPromise
  stop()

  assert.equal(count, 1)
  const remaining = await readOutbox('user-1')
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].key, 'like:p2')
})

test('bookmarks savedStoreBindUser resets optimistic map across account switch', () => {
  createMockWindow()
  savedStoreBindUser('user-a')
  assert.equal(isSaved('post', 'post-1'), false)
  // Optimistic toggle before network call rejects without backend config.
  void toggleSaved('post', 'post-1').catch(() => {})
  assert.equal(isSaved('post', 'post-1'), true)

  savedStoreBindUser('user-b')
  assert.equal(isSaved('post', 'post-1'), false)
})

test('pulse_quiz offline queue replays cleanly once network recovers and merges with server attempts', async () => {
  createMockWindow()
  let networkOnline = false
  const syncedQuizzes: string[] = []
  const stop = initOutboxSync('user-q', async action => {
    if (!networkOnline) throw new Error('Failed to fetch')
    if (action.kind === 'pulse_quiz') syncedQuizzes.push(`${action.quizId}:${action.answers.join(',')}`)
  })

  await enqueueOutboxAction({
    key: 'pulse_quiz:user-q:quiz-1',
    kind: 'pulse_quiz',
    userId: 'user-q',
    quizId: 'quiz-1',
    version: 1,
    answers: [0, 2, 1, 0],
    resultKey: 0,
    queuedAt: 500,
  })

  // Offline flush keeps quiz safely queued
  const firstAttempt = await flushOutbox('user-q')
  assert.equal(firstAttempt, 0)
  const queued = await readOutbox('user-q')
  assert.equal(queued.length, 1)

  // Before online sync completes, mergeAttemptsWithOutbox ensures quiz-1 stays marked completed
  const merged = mergeAttemptsWithOutbox(
    [{ quizId: 'quiz-older', version: 1, resultKey: 2, at: '2026-11-30T10:00:00.000Z' }],
    queued,
  )
  assert.equal(merged.length, 2)
  assert.ok(merged.some(a => a.quizId === 'quiz-1' && a.resultKey === 0))

  // Online recovery submits quiz and clears outbox
  networkOnline = true
  const replayed = await flushOutbox('user-q')
  stop()
  assert.equal(replayed, 1)
  assert.deepEqual(syncedQuizzes, ['quiz-1:0,2,1,0'])
  assert.equal((await readOutbox('user-q')).length, 0)
})

test('quiz mid-progress draft saves per user and clears cleanly on finish', async () => {
  createMockWindow()
  saveQuizDraft('user-draft', {
    quizId: 'quiz-7',
    version: 2,
    answers: [1, 0, null, null],
    step: 2,
    updatedAt: Date.now(),
  })
  const hit = await readQuizDraft('user-draft', 'quiz-7', 2)
  assert.ok(hit)
  assert.equal(hit.step, 2)
  assert.deepEqual(hit.answers, [1, 0, null, null])
  assert.equal(await readQuizDraft('other-user', 'quiz-7', 2), null)
  clearQuizDraft('user-draft')
  assert.equal(await readQuizDraft('user-draft', 'quiz-7', 2), null)
})
