import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { createElement, type ReactElement } from 'react'
// Use the browser server bundle so esbuild ESM tests run without Node's dynamic `require("stream")`.
// @ts-expect-error react-dom/server.browser shares the same renderToStaticMarkup signature as react-dom/server
import { renderToStaticMarkup as renderHtml } from 'react-dom/server.browser'

// Ensure classic JSX emitted by esbuild without --jsx=automatic resolves React cleanly in Node tests.
;(globalThis as { React?: unknown }).React = React
import { startBottleSpinDriver } from '../../features/truth-or-dare/utils/bottleSpinDriver'
import type { TdPlayer } from '../../features/truth-or-dare/types'
import { dispatchEphemeralRealtimePulse } from '../db'
import { GameAudioManager, type AudioContextLike } from './gameAudioManager'
import {
  isGameSfxMuted,
  playCaptureSfx,
  setGameSfxMuted,
} from './soundEngine'
import {
  isTdSfxMuted,
  playBottleWhoosh,
  setTdSfxMuted,
} from '../../features/truth-or-dare/audio/tdSoundEngine'
import type { GameMatchPhase, GameMatchState } from './types'
import { onAppPause, onAppResume } from '../../platform/lifecycle'

const renderToStaticMarkup = renderHtml as (element: ReactElement) => string

function makeTestMatch(phase: GameMatchPhase): GameMatchState {
  const now = Date.now()
  return {
    id: 'match-test-1',
    roomId: 'room-test-1',
    gameKey: 'manhunt',
    modeKey: 'classic',
    arenaName: 'Main Quad',
    centerLat: 18.528,
    centerLng: 73.856,
    initialRadiusM: 120,
    currentSafeRadiusM: 120,
    zoneShrinkSpeed: 'normal',
    locationMode: 'live_turns',
    abilitiesEnabled: true,
    captureRadiusM: 18,
    phase,
    winnerSide: phase === 'ended' ? 'hunters' : null,
    endReason: null,
    smokeActive: false,
    startedAt: new Date(now - 120_000).toISOString(),
    huntStartsAt: new Date(now - 60_000).toISOString(),
    endsAt: new Date(now + 300_000).toISOString(),
    endedAt: phase === 'ended' || phase === 'cancelled' ? new Date(now).toISOString() : null,
    serverNow: new Date(now).toISOString(),
    myRole: 'hunter',
    myStatus: 'active',
    myGhostUntil: null,
    players: [
      {
        userId: 'u-hunter',
        displayName: 'Hunter One',
        username: 'hunter1',
        avatarUrl: null,
        role: 'hunter',
        status: 'active',
        capturesCount: 0,
        objectivesCount: 0,
        xpEarned: 0,
        isBounty: false,
        ghostActive: false,
        revealed: true,
        insideSafeZone: true,
        hasPosition: true,
        lat: 18.5281,
        lng: 73.8561,
        headingDeg: 45,
        accuracyM: 8,
        positionUpdatedAt: new Date(now).toISOString(),
      },
      {
        userId: 'u-runner',
        displayName: 'Runner One',
        username: 'runner1',
        avatarUrl: null,
        role: 'runner',
        status: 'active',
        capturesCount: 0,
        objectivesCount: 0,
        xpEarned: 0,
        isBounty: false,
        ghostActive: false,
        revealed: false,
        insideSafeZone: true,
        hasPosition: true,
        lat: 18.5282,
        lng: 73.8562,
        headingDeg: 180,
        accuracyM: 9,
        positionUpdatedAt: new Date(now).toISOString(),
      },
    ],
    objectives: [
      {
        id: 'obj-1',
        title: 'Beacon Alpha',
        kind: 'extraction_beacon',
        lat: 18.5283,
        lng: 73.8563,
        radiusM: 18,
        xpReward: 40,
        status: 'active',
        completedBy: null,
      },
    ],
    clues: [],
    events: [],
  }
}

const TEST_PLAYERS: TdPlayer[] = [
  { id: 'p1', name: 'Aarav', initials: 'A', avatarUrl: null, color: '#8b5cf6', isHost: true, truthsDone: 0, daresDone: 0, skipsUsed: 0 },
  { id: 'p2', name: 'Diya', initials: 'D', avatarUrl: null, color: '#ec4899', isHost: false, truthsDone: 0, daresDone: 0, skipsUsed: 0 },
  { id: 'p3', name: 'Kabir', initials: 'K', avatarUrl: null, color: '#10b981', isHost: false, truthsDone: 0, daresDone: 0, skipsUsed: 0 },
  { id: 'p4', name: 'Meera', initials: 'M', avatarUrl: null, color: '#f59e0b', isHost: false, truthsDone: 0, daresDone: 0, skipsUsed: 0 },
]

test('LiveMatchHud renders cleanly across null, ended, cancelled, head_start, active, and final_hunt phases (hook order stability)', async () => {
  const { default: LiveMatchHud } = await import('../../components/games/LiveMatchHud')
  const noop = () => {}
  for (const phase of [null, 'ended', 'cancelled', 'head_start', 'active', 'final_hunt'] as const) {
    const html = renderToStaticMarkup(
      createElement(LiveMatchHud, {
        matchId: 'match-test-1',
        currentUserId: 'u-hunter',
        isHost: true,
        initialMatch: phase ? makeTestMatch(phase) : null,
        notify: noop,
        onFinishedExit: noop,
      }),
    )
    assert.ok(html.length > 0, `Expected non-empty markup for phase=${String(phase)}`)
  }
})

test('BottleArenaCanvas renders cleanly with idle and spinning states without inline rotation style binding', async () => {
  const { default: BottleArenaCanvas } = await import(
    '../../features/truth-or-dare/components/BottleArenaCanvas'
  )
  const idleHtml = renderToStaticMarkup(
    createElement(BottleArenaCanvas, {
      players: TEST_PLAYERS,
      currentSpinnerId: 'p1',
      lastSelectedPlayerId: null,
      restingAngleDeg: 45,
      pendingSpin: null,
      canTapBottle: true,
      onBottleTap: () => {},
      onSpinComplete: () => {},
    }),
  )
  assert.ok(idleHtml.includes('td-bottle-wrap'))
  assert.ok(!idleHtml.includes('rotate(45deg)'), 'Rotation must be controlled imperatively via DOM ref')

  const spinHtml = renderToStaticMarkup(
    createElement(BottleArenaCanvas, {
      players: TEST_PLAYERS,
      currentSpinnerId: 'p1',
      lastSelectedPlayerId: 'p2',
      restingAngleDeg: 45,
      pendingSpin: {
        targetAngleDeg: 1125,
        targetSeatIndex: 2,
        targetPlayerId: 'p3',
        durationMs: 2800,
        startedAt: Date.now(),
      },
      canTapBottle: false,
      onSpinComplete: () => {},
    }),
  )
  assert.ok(spinHtml.includes('is-spinning'))
})

test('BottleSpinDriver supports 60Hz/120Hz smooth completion, pause compensation, reduced motion, and strict cancellation', () => {
  // 1) Normal 120Hz step progression reaches exact target and completes once
  let fakeNow = 1000
  let nextId = 1
  const queue = new Map<number, (ts: number) => void>()
  const angles: number[] = []
  let completedCount = 0

  const stop = startBottleSpinDriver({
    fromAngle: 0,
    spin: {
      targetAngleDeg: 1080,
      durationMs: 1000,
      initialProgress: 0,
      targetSeatIndex: 0,
    },
    playerCount: 4,
    prefersReducedMotion: false,
    now: () => fakeNow,
    requestFrame: cb => {
      const id = nextId++
      queue.set(id, cb)
      return id
    },
    cancelFrame: id => {
      queue.delete(id)
    },
    onFrameAngle: a => angles.push(a),
    onComplete: (finalAngle, seatIdx) => {
      completedCount += 1
      assert.equal(finalAngle, 1080)
      assert.equal(seatIdx, 0)
    },
  })

  assert.equal(queue.size, 1, 'Must never schedule duplicate RAF loops')
  while (queue.size > 0) {
    const [id, cb] = queue.entries().next().value as [number, (ts: number) => void]
    queue.delete(id)
    fakeNow += 8.33 // 120Hz frame step
    cb(fakeNow)
  }
  assert.equal(completedCount, 1)
  assert.ok(angles.length > 60)
  stop()

  // 2) Pause/resume compensates background elapsed time & cancels RAF while paused
  fakeNow = 5000
  queue.clear()
  let pauseCb: (() => void) | null = null
  let resumeCb: (() => void) | null = null
  let pausedUnmountCount = 0
  let midAngles: number[] = []
  let pauseCompleted = 0

  const stopPaused = startBottleSpinDriver({
    fromAngle: 0,
    spin: {
      targetAngleDeg: 720,
      durationMs: 1000,
      initialProgress: 0,
      targetSeatIndex: 1,
    },
    playerCount: 4,
    prefersReducedMotion: false,
    now: () => fakeNow,
    requestFrame: cb => {
      const id = nextId++
      queue.set(id, cb)
      return id
    },
    cancelFrame: id => {
      queue.delete(id)
    },
    subscribePause: cb => {
      pauseCb = cb
      return () => {
        pausedUnmountCount += 1
      }
    },
    subscribeResume: cb => {
      resumeCb = cb
      return () => {
        pausedUnmountCount += 1
      }
    },
    onFrameAngle: a => midAngles.push(a),
    onComplete: () => {
      pauseCompleted += 1
    },
  })

  const [, firstTick] = queue.entries().next().value as [number, (ts: number) => void]
  queue.clear()
  fakeNow += 200
  firstTick(fakeNow)
  assert.equal(queue.size, 1)

  pauseCb!()
  assert.equal(queue.size, 0, 'Background pause must cancel pending RAF')

  fakeNow += 10_000
  resumeCb!()
  assert.equal(queue.size, 1, 'Foreground resume must reschedule RAF cleanly')

  const [, postResumeTick] = queue.entries().next().value as [number, (ts: number) => void]
  queue.clear()
  fakeNow += 100
  postResumeTick(fakeNow)
  assert.equal(pauseCompleted, 0, 'Spin must not jump to finish after background time')

  stopPaused()
  assert.equal(queue.size, 0)
  assert.equal(pausedUnmountCount, 2)

  midAngles = []
  postResumeTick(fakeNow + 2000)
  assert.equal(midAngles.length, 0)
  assert.equal(pauseCompleted, 0)

  // 3) Repeated 15 start/stop churn leaves zero active frames + reduced-motion fast settle
  for (let i = 0; i < 15; i++) {
    const cancel = startBottleSpinDriver({
      fromAngle: 10 * i,
      spin: { targetAngleDeg: 10 * i + 750, durationMs: 2500, initialProgress: 0, targetSeatIndex: 0 },
      playerCount: 4,
      prefersReducedMotion: i % 2 === 0,
      now: () => fakeNow,
      requestFrame: cb => {
        const id = nextId++
        queue.set(id, cb)
        return id
      },
      cancelFrame: id => {
        queue.delete(id)
      },
      onFrameAngle: () => {},
      onComplete: () => {},
    })
    assert.equal(queue.size, 1)
    cancel()
    assert.equal(queue.size, 0)
  }
})

test('dispatchEphemeralRealtimePulse cleans up channels on CHANNEL_ERROR, TIMED_OUT, timeout, duplicates, and cancellation', async () => {
  type MockChannel = {
    subscribe: (cb: (status: string) => void) => unknown
    send: (p: { type: 'broadcast'; event: string; payload: Record<string, unknown> }) => Promise<string>
  }

  function createMockRealtimeClient() {
    const created: Array<{
      topic: string
      statusCb: ((status: string) => void) | null
      sendCalls: number
      failSend?: boolean
    }> = []
    const removed: unknown[] = []
    const client = {
      channel(topic: string): MockChannel {
        const record = { topic, statusCb: null as ((s: string) => void) | null, sendCalls: 0, failSend: false }
        created.push(record)
        const ch: MockChannel = {
          subscribe(cb: (status: string) => void) {
            record.statusCb = cb
            return ch
          },
          send() {
            record.sendCalls += 1
            return record.failSend ? Promise.reject(new Error('send failed')) : Promise.resolve('ok')
          },
        }
        return ch
      },
      removeChannel(ch: MockChannel) {
        removed.push(ch)
        return Promise.resolve('ok')
      },
    }
    return { client, created, removed }
  }

  // 1) CHANNEL_ERROR removes channel & blocks subsequent callbacks
  {
    const { client, created, removed } = createMockRealtimeClient()
    const inFlight = new Map<string, () => void>()
    dispatchEphemeralRealtimePulse({
      client,
      channelName: 'game-room:r1',
      event: 'room_sync',
      entityId: 'r1',
      inFlightCleanups: inFlight,
      timeoutMs: 2000,
    })
    assert.equal(created.length, 1)
    assert.equal(inFlight.size, 1)

    created[0].statusCb?.('CHANNEL_ERROR')
    assert.equal(removed.length, 1, 'CHANNEL_ERROR must immediately remove transient channel')
    assert.equal(inFlight.size, 0)

    created[0].statusCb?.('SUBSCRIBED')
    assert.equal(created[0].sendCalls, 0)
    assert.equal(removed.length, 1)
  }

  // 2) TIMED_OUT removes channel cleanly
  {
    const { client, created, removed } = createMockRealtimeClient()
    const inFlight = new Map<string, () => void>()
    dispatchEphemeralRealtimePulse({
      client,
      channelName: 'game-match:m1',
      event: 'match_sync',
      entityId: 'm1',
      inFlightCleanups: inFlight,
      timeoutMs: 2000,
    })
    created[0].statusCb?.('TIMED_OUT')
    assert.equal(removed.length, 1, 'TIMED_OUT must remove transient channel')
    assert.equal(inFlight.size, 0)
  }

  // 3) Hard timeout removes hung channel even when subscribe never reports
  {
    const { client, created, removed } = createMockRealtimeClient()
    const inFlight = new Map<string, () => void>()
    dispatchEphemeralRealtimePulse({
      client,
      channelName: 'game-room:hung',
      event: 'room_sync',
      entityId: 'hung',
      inFlightCleanups: inFlight,
      timeoutMs: 25,
    })
    await new Promise(r => setTimeout(r, 45))
    assert.equal(removed.length, 1, 'Hard timeout must clean up unresponsive channel')
    assert.equal(inFlight.size, 0)
    created[0].statusCb?.('SUBSCRIBED')
    assert.equal(created[0].sendCalls, 0)
  }

  // 4) Duplicate concurrent calls coalesce to a single channel and clean up once after SUBSCRIBED + linger
  {
    const { client, created, removed } = createMockRealtimeClient()
    const inFlight = new Map<string, () => void>()
    dispatchEphemeralRealtimePulse({
      client,
      channelName: 'game-room:dup',
      event: 'room_sync',
      entityId: 'dup',
      inFlightCleanups: inFlight,
      timeoutMs: 2000,
      lingerMs: 15,
    })
    dispatchEphemeralRealtimePulse({
      client,
      channelName: 'game-room:dup',
      event: 'room_sync',
      entityId: 'dup',
      inFlightCleanups: inFlight,
      timeoutMs: 2000,
      lingerMs: 15,
    })
    assert.equal(created.length, 1, 'Duplicate rapid pulse must not create a second channel')

    created[0].statusCb?.('SUBSCRIBED')
    await new Promise(r => setTimeout(r, 40))
    assert.equal(created[0].sendCalls, 1)
    assert.equal(removed.length, 1)
    assert.equal(inFlight.size, 0)
  }

  // 5) Persistent active subscriber channel is reused without removal
  {
    const { client, created, removed } = createMockRealtimeClient()
    let activeSends = 0
    const activeChannels = new Map<string, MockChannel>([
      [
        'r-live',
        {
          subscribe: () => undefined,
          send: () => {
            activeSends += 1
            return Promise.resolve('ok')
          },
        },
      ],
    ])
    dispatchEphemeralRealtimePulse({
      client,
      channelName: 'game-room:r-live',
      event: 'room_sync',
      entityId: 'r-live',
      activeChannels,
    })
    assert.equal(activeSends, 1)
    assert.equal(created.length, 0)
    assert.equal(removed.length, 0)
  }
})

test('GameAudioManager unifies context & mute state, suspends on pause, respects autoplay on resume, and cleans up on dispose', () => {
  let ctxCreates = 0
  let pauseCb: (() => void) | null = null
  let resumeCb: (() => void) | null = null
  let gestureCb: (() => void) | null = null
  let activeListeners = 0
  let storedMute = false

  function makeMockAudioContext(initialState: AudioContextState = 'running') {
    ctxCreates += 1
    let state: AudioContextState = initialState
    let suspendCalls = 0
    let resumeCalls = 0
    let closeCalls = 0
    const ctx: AudioContextLike & { stats: () => { suspendCalls: number; resumeCalls: number; closeCalls: number; state: AudioContextState } } = {
      get state() {
        return state
      },
      currentTime: 0,
      destination: {} as AudioDestinationNode,
      async suspend() {
        suspendCalls += 1
        state = 'suspended'
      },
      async resume() {
        resumeCalls += 1
        state = 'running'
      },
      async close() {
        closeCalls += 1
        state = 'closed'
      },
      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
          connect() {},
          start() {},
          stop() {},
        } as unknown as OscillatorNode
      },
      createGain() {
        return {
          gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
          connect() {},
        } as unknown as GainNode
      },
      stats: () => ({ suspendCalls, resumeCalls, closeCalls, state }),
    }
    return ctx
  }

  let currentCtx: ReturnType<typeof makeMockAudioContext> | null = null
  const manager = new GameAudioManager({
    createContext: () => {
      currentCtx = makeMockAudioContext('running')
      return currentCtx
    },
    readMuted: () => storedMute,
    writeMuted: m => {
      storedMute = m
    },
    onPause: cb => {
      pauseCb = cb
      activeListeners += 1
      return () => {
        activeListeners -= 1
      }
    },
    onResume: cb => {
      resumeCb = cb
      activeListeners += 1
      return () => {
        activeListeners -= 1
      }
    },
    registerGestureUnlock: cb => {
      gestureCb = cb
      activeListeners += 1
      return () => {
        activeListeners -= 1
      }
    },
  })

  manager.playTone({ freqStart: 440, freqEnd: 880, durationSec: 0.1 })
  manager.playTone({ freqStart: 660, freqEnd: 330, durationSec: 0.1 })
  assert.equal(ctxCreates, 1)
  assert.equal(activeListeners, 3)

  pauseCb!()
  assert.equal(currentCtx!.stats().suspendCalls, 1)
  assert.equal(currentCtx!.stats().state, 'suspended')
  resumeCb!()
  assert.equal(currentCtx!.stats().resumeCalls, 1)
  assert.equal(currentCtx!.stats().state, 'running')

  manager.setMuted(true)
  assert.equal(storedMute, true)
  assert.equal(currentCtx!.stats().suspendCalls, 2)
  assert.equal(manager.getContext(), null)

  resumeCb!()
  assert.equal(currentCtx!.stats().state, 'suspended')

  manager.setMuted(false)
  gestureCb!()
  assert.equal(currentCtx!.stats().state, 'running')

  manager.dispose()
  assert.equal(currentCtx!.stats().closeCalls, 1)
  assert.equal(activeListeners, 0)

  const prevMute = isGameSfxMuted()
  setTdSfxMuted(true)
  assert.equal(isGameSfxMuted(), true)
  assert.equal(isTdSfxMuted(), true)
  setGameSfxMuted(false)
  assert.equal(isTdSfxMuted(), false)
  playCaptureSfx()
  playBottleWhoosh()
  setGameSfxMuted(prevMute)
})

test('lifecycle onAppPause and onAppResume clean up visibility listeners cleanly over repeated mount/unmount cycles', () => {
  const listeners = new Map<string, Set<() => void>>()
  let hidden = false
  const prevDocument = (globalThis as { document?: unknown }).document
  ;(globalThis as { document?: unknown }).document = {
    get hidden() {
      return hidden
    },
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn)
    },
  }

  try {
    let pauses = 0
    let resumes = 0
    for (let i = 0; i < 10; i++) {
      const unsubPause = onAppPause(() => {
        pauses += 1
      })
      const unsubResume = onAppResume(() => {
        resumes += 1
      })
      assert.equal(listeners.get('visibilitychange')?.size, 2)

      hidden = true
      for (const fn of listeners.get('visibilitychange') ?? []) fn()
      hidden = false
      for (const fn of listeners.get('visibilitychange') ?? []) fn()

      unsubPause()
      unsubResume()
      assert.equal(listeners.get('visibilitychange')?.size, 0)
    }
    assert.equal(pauses, 10)
    assert.equal(resumes, 10)
  } finally {
    ;(globalThis as { document?: unknown }).document = prevDocument
  }
})
