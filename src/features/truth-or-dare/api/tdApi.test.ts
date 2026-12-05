import test from 'node:test'
import assert from 'node:assert/strict'
import {
  computeClockOffsetMs,
  computeRemainingDeadlineMs,
  computeRemainingSpinMs,
  shouldAcceptSnapshot,
} from './tdOnlineTypes'
import {
  clearOnlineTdRoomRef,
  isTransientRpcError,
  isValidTdRoomCode,
  normalizeTdRoomCode,
  readOnlineTdRoomRef,
  saveOnlineTdRoomRef,
} from './tdApi'
import { extractOnlineUserIdsFromPresence } from './tdRealtime'
import {
  clearPendingTdLaunch,
  parseTdHashLaunch,
  readPendingTdLaunch,
  savePendingTdLaunch,
  scrubTdLaunchHash,
} from './tdLaunchStorage'
import { onlineSnapshotToSummaryState } from './tdOnlineAdapters'

test('Monotonic eventSeq gate rejects stale snapshots and accepts forward state', () => {
  assert.equal(shouldAcceptSnapshot(null, { eventSeq: 1 }), true)
  assert.equal(shouldAcceptSnapshot(5, { eventSeq: 4 }), false)
  assert.equal(shouldAcceptSnapshot(5, { eventSeq: 5 }), true)
  assert.equal(shouldAcceptSnapshot(5, { eventSeq: 8 }), true)
})

test('Clock-skew correction computes accurate remaining spin & deadline timers', () => {
  const serverNow = '2026-12-05T14:00:00.000Z'
  const spinStartedAt = '2026-12-05T13:59:58.500Z' // 1.5s elapsed server-side
  // Simulate client local clock 10 seconds FAST compared to server
  const fastClientNow = Date.parse(serverNow) + 10_000
  const offset = computeClockOffsetMs(serverNow, fastClientNow)
  assert.equal(offset, -10_000)

  const remaining = computeRemainingSpinMs(spinStartedAt, 3600, offset, fastClientNow)
  assert.equal(remaining, 2100)

  const deadline = '2026-12-05T14:01:30.000Z' // 90s ahead of serverNow
  const remDeadline = computeRemainingDeadlineMs(deadline, offset, fastClientNow)
  assert.equal(remDeadline, 90_000)
})

test('7-char room code validator enforces unambiguous alphabet strictly', () => {
  assert.equal(normalizeTdRoomCode(' ab-7k9q2! '), 'AB7K9Q2')
  assert.equal(isValidTdRoomCode('AB7K9Q2'), true)
  assert.equal(isValidTdRoomCode('AB7K9O2'), false) // 'O' excluded
  assert.equal(isValidTdRoomCode('AB7K912'), false) // '1' excluded
  assert.equal(isValidTdRoomCode('AB7K9Q'), false)  // 6 chars too short
})

test('Transient retry classifier retries network & Postgres serialization errors but never business rejections', () => {
  assert.equal(isTransientRpcError({ code: '40001' }), true)
  assert.equal(isTransientRpcError({ code: '40P01' }), true)
  assert.equal(isTransientRpcError(new Error('TypeError: Failed to fetch')), true)
  assert.equal(isTransientRpcError(new Error('This room is currently full.')), false)
  assert.equal(isTransientRpcError(new Error('Too many invalid room code attempts.')), false)
})

test('Presence extraction & online room ref storage obey user scoping and TTL', () => {
  const online = extractOnlineUserIdsFromPresence({
    u1: [{ userId: 'u1' }],
    u2: [{ userId: 'u2' }, { userId: '' }],
  })
  assert.deepEqual([...online].sort(), ['u1', 'u2'])

  const store = new Map<string, string>()
  const prevWindow = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    },
  }
  try {
    saveOnlineTdRoomRef('user_a', 'room_123')
    assert.equal(readOnlineTdRoomRef('user_a')?.roomId, 'room_123')
    assert.equal(readOnlineTdRoomRef('user_b'), null)
    clearOnlineTdRoomRef()
    assert.equal(readOnlineTdRoomRef('user_a'), null)
  } finally {
    ;(globalThis as { window?: unknown }).window = prevWindow
  }
})

test('Deep-link parser, pending launch persistence, hash scrub, and summary adapter work safely', () => {
  const codeIntent = parseTdHashLaunch('#game/td/ab7k9q2')
  assert.ok(codeIntent)
  assert.equal(codeIntent.kind, 'room_code')
  if (codeIntent.kind === 'room_code') {
    assert.equal(codeIntent.code, 'AB7K9Q2')
  }

  assert.equal(parseTdHashLaunch('#game/td/AB7K9O2'), null) // excluded ambiguous O

  const inviteUuid = '123e4567-e89b-12d3-a456-426614174000'
  const invIntent = parseTdHashLaunch(`#game/td-invite/${inviteUuid}`)
  assert.ok(invIntent)
  assert.equal(invIntent.kind, 'invite')

  const store = new Map<string, string>()
  let replacedUrl = ''
  const prevWindow = (globalThis as { window?: unknown }).window
  const prevDocument = (globalThis as { document?: unknown }).document
  ;(globalThis as { document?: unknown }).document = { title: 'CAMPUS' }
  ;(globalThis as { window?: unknown }).window = {
    location: {
      hash: '#game/td/AB7K9Q2',
      pathname: '/',
      search: '',
    },
    history: {
      state: { k: 1 },
      replaceState: (_s: unknown, _t: string, next: string) => {
        replacedUrl = next
      },
    },
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    },
  }
  try {
    savePendingTdLaunch(codeIntent)
    assert.equal(readPendingTdLaunch()?.attemptId, codeIntent.attemptId)
    scrubTdLaunchHash()
    assert.equal(replacedUrl, '/#games')
    clearPendingTdLaunch()
    assert.equal(readPendingTdLaunch(), null)
  } finally {
    ;(globalThis as { window?: unknown }).window = prevWindow
    ;(globalThis as { document?: unknown }).document = prevDocument
  }

  const summaryState = onlineSnapshotToSummaryState({
    id: 'room_1',
    code: 'AB7K9Q2',
    hostId: 'u1',
    visibility: 'private',
    status: 'completed',
    difficulty: 'medium',
    selectedCategoryIds: ['funny_casual'],
    allowCustomPrompts: true,
    maxPlayers: 12,
    turnTimeoutSec: 90,
    currentSpinnerId: 'u1',
    lastSelectedPlayerId: 'u2',
    selectedPlayerId: null,
    bottleAngleDeg: 0,
    spinStartedAt: null,
    spinDurationMs: 3600,
    phaseDeadlineAt: null,
    currentRoundNo: 2,
    roundPhase: 'idle',
    eventSeq: 9,
    canClaimHost: false,
    turnTimeoutElapsed: false,
    serverNow: '2026-12-05T14:00:00.000Z',
    expiresAt: '2026-12-05T18:00:00.000Z',
    players: [
      {
        userId: 'u1',
        seatIndex: 0,
        displayName: 'Aarav',
        username: 'aarav',
        avatarUrl: null,
        isHost: true,
        isReady: true,
        isConnected: true,
        lastHeartbeatAt: '2026-12-05T14:00:00.000Z',
        truthsDone: 1,
        daresDone: 0,
        skipsUsed: 0,
        joinedAt: '2026-12-05T13:50:00.000Z',
      },
      {
        userId: 'u2',
        seatIndex: 1,
        displayName: 'Maya',
        username: 'maya',
        avatarUrl: null,
        isHost: false,
        isReady: true,
        isConnected: true,
        lastHeartbeatAt: '2026-12-05T14:00:00.000Z',
        truthsDone: 0,
        daresDone: 1,
        skipsUsed: 0,
        joinedAt: '2026-12-05T13:51:00.000Z',
      },
    ],
    currentRound: null,
    customPrompts: [],
    roundHistory: [
      {
        roundNo: 1,
        spinnerUserId: 'u1',
        selectedUserId: 'u2',
        selectedName: 'Maya',
        chosenType: 'dare',
        promptText: 'Compliment two players!',
        categoryId: 'funny_casual',
        difficulty: 'medium',
        isCustom: false,
        outcome: 'completed',
        completedAt: '2026-12-05T13:55:00.000Z',
      },
    ],
  })
  assert.equal(summaryState.screen, 'summary')
  assert.equal(summaryState.players.length, 2)
  assert.equal(summaryState.roundHistory[0]?.categoryTitle, 'Funny & Casual')
})
