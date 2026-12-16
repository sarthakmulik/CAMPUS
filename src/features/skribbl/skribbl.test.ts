import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { createElement, type ReactElement } from 'react'
// @ts-expect-error react-dom/server.browser shares renderToStaticMarkup signature
import { renderToStaticMarkup as renderHtml } from 'react-dom/server.browser'

;(globalThis as { React?: unknown }).React = React

import { GAME_MANIFEST } from '../../lib/games/registry'
import { isGameSfxMuted, setGameSfxMuted } from '../../lib/games/soundEngine'
import {
  isSkSfxMuted,
  playSkCorrectGuessSfx,
  playSkRoundCompleteSfx,
  playSkRoundCountdownSfx,
  playSkTimerWarningSfx,
  playSkVictorySfx,
  setSkSfxMuted,
} from './audio/skSoundEngine'
import { parseSkHashLaunch } from './api/skLaunchStorage'
import { subscribeSkRoom } from './api/skRealtime'
import { SkribblPixiStage } from './engine/SkribblPixiStage'
import type { SkRoomSnapshot } from './types'
import {
  DrawRateLimiter,
  SK_LOGICAL_HEIGHT,
  SK_LOGICAL_WIDTH,
  SK_MAX_DRAW_EVENTS_PER_SEC,
  SK_MAX_POINTS_PER_PACKET,
  SK_MAX_STROKES_PER_TURN,
  clampStrokeWidth,
  computeSkClockOffsetMs,
  computeSkRemainingMs,
  isValidSkRoomCode,
  mapPointerToNormalized,
  maskPracticeWord,
  normalizeGuessText,
  normalizeSkRoomCode,
  normalizedToLogicalPoint,
  sanitizeStrokeColor,
  shouldAcceptSkSnapshot,
  validateDrawBroadcastPacket,
} from './utils/skDrawProtocol'

const renderToStaticMarkup = renderHtml as (el: ReactElement) => string

function makeSkSnapshot(overrides: Partial<SkRoomSnapshot> = {}): SkRoomSnapshot {
  const now = Date.now()
  return {
    id: 'sk-room-1',
    code: 'SK7M2P9',
    hostId: 'u-host',
    visibility: 'private',
    status: 'drawing',
    maxPlayers: 12,
    roundCount: 3,
    drawTimeSec: 75,
    difficulty: 'mixed',
    currentRound: 1,
    currentTurnIndex: 0,
    totalTurns: 6,
    currentArtistId: 'u-artist',
    wordCategory: 'campus',
    wordLength: 6,
    maskedHint: '_ _ _ _ _ _',
    revealedWord: null,
    turnStartedAt: new Date(now - 10_000).toISOString(),
    turnEndsAt: new Date(now + 65_000).toISOString(),
    revealEndsAt: null,
    xpAwarded: false,
    canClaimHost: false,
    eventSeq: 4,
    serverNow: new Date(now).toISOString(),
    players: [
      {
        id: 'p1',
        userId: 'u-host',
        displayName: 'Host User',
        username: 'hostuser',
        avatarUrl: null,
        seatIndex: 1,
        isHost: true,
        isReady: true,
        score: 260,
        roundScore: 260,
        hasGuessed: true,
        guessRank: 1,
        xpEarned: 0,
        isActive: true,
        connectionState: 'online',
        lastHeartbeatAt: new Date(now).toISOString(),
      },
      {
        id: 'p2',
        userId: 'u-artist',
        displayName: 'Artist User',
        username: 'artistuser',
        avatarUrl: null,
        seatIndex: 2,
        isHost: false,
        isReady: true,
        score: 45,
        roundScore: 45,
        hasGuessed: false,
        guessRank: null,
        xpEarned: 0,
        isActive: true,
        connectionState: 'online',
        lastHeartbeatAt: new Date(now).toISOString(),
      },
    ],
    guesses: [
      {
        id: 'g1',
        roundNo: 1,
        turnIndex: 0,
        userId: 'u-host',
        authorName: 'Host User',
        kind: 'correct',
        message: 'Host User guessed the word! (+260 pts)',
        pointsAwarded: 260,
        createdAt: new Date(now).toISOString(),
      },
    ],
    ...overrides,
  }
}

test('GAME_MANIFEST & deep-link parser support skribbl cleanly', () => {
  assert.ok(GAME_MANIFEST.skribbl)
  assert.equal(GAME_MANIFEST.skribbl.accent, '#6654f5')

  assert.equal(normalizeSkRoomCode('sk-7m 2p9x!'), 'SK7M2P9')
  assert.equal(isValidSkRoomCode('SK7M2P9'), true)
  assert.equal(isValidSkRoomCode('O1I0XXX'), false) // ambiguous 0/O/1/I disallowed

  const codeIntent = parseSkHashLaunch('#game/sk/SK7M2P9')
  assert.equal(codeIntent?.kind, 'room_code')
  if (codeIntent?.kind === 'room_code') assert.equal(codeIntent.code, 'SK7M2P9')

  const invIntent = parseSkHashLaunch('#game/sk-invite/550e8400-e29b-41d4-a716-446655440000')
  assert.equal(invIntent?.kind, 'invite')
  assert.equal(parseSkHashLaunch('#game/sk/bad'), null)
})

test('Drawing coordinate transforms preserve 4:3 precision across viewports & reject invalid geometry', () => {
  // Desktop 800x600 viewport center -> (0.5, 0.5) -> logical (400, 300)
  const ptDesktop = mapPointerToNormalized(500, 400, { left: 100, top: 100, width: 800, height: 600 }, 0.8)
  assert.ok(ptDesktop)
  assert.equal(ptDesktop.x, 0.5)
  assert.equal(ptDesktop.y, 0.5)
  assert.deepEqual(normalizedToLogicalPoint(ptDesktop), { x: SK_LOGICAL_WIDTH * 0.5, y: SK_LOGICAL_HEIGHT * 0.5 })

  // Portrait Android 360x270 (4:3) -> bottom-right maps identically to (1, 1) -> logical (800, 600)
  const ptMobile = mapPointerToNormalized(370, 320, { left: 10, top: 50, width: 360, height: 270 })
  assert.ok(ptMobile)
  assert.equal(ptMobile.x, 1)
  assert.equal(ptMobile.y, 1)
  assert.deepEqual(normalizedToLogicalPoint(ptMobile), { x: 800, y: 600 })

  // Clamping & invalid geometry guards
  const clamped = mapPointerToNormalized(-50, 9999, { left: 0, top: 0, width: 400, height: 300 })
  assert.deepEqual(clamped, { x: 0, y: 1 })
  assert.equal(mapPointerToNormalized(10, 10, { left: 0, top: 0, width: 0, height: 300 }), null)
  assert.equal(mapPointerToNormalized(Number.NaN, 10, { left: 0, top: 0, width: 400, height: 300 }), null)
})

test('validateDrawBroadcastPacket enforces artist authority, turn isolation, payload caps, and rate limiting', () => {
  const ctx = { expectedArtistId: 'artist-1', expectedTurnIndex: 2 }

  // 1) Non-artist spoof rejected cleanly
  assert.equal(
    validateDrawBroadcastPacket(
      {
        type: 'stroke_segment',
        senderId: 'hacker-2',
        turnIndex: 2,
        seq: 1,
        strokeId: 's1',
        tool: 'pen',
        color: '#6654f5',
        width: 9,
        points: [{ x: 0.2, y: 0.2 }],
      },
      ctx,
    ),
    null,
  )

  // 2) Wrong turn rejected cleanly
  assert.equal(
    validateDrawBroadcastPacket(
      {
        type: 'stroke_segment',
        senderId: 'artist-1',
        turnIndex: 1,
        seq: 1,
        strokeId: 's1',
        tool: 'pen',
        color: '#6654f5',
        width: 9,
        points: [{ x: 0.2, y: 0.2 }],
      },
      ctx,
    ),
    null,
  )

  // 3) Oversized batch (> SK_MAX_POINTS_PER_PACKET) rejected cleanly
  const tooManyPoints = Array.from({ length: SK_MAX_POINTS_PER_PACKET + 1 }, () => ({ x: 0.5, y: 0.5 }))
  assert.equal(
    validateDrawBroadcastPacket(
      {
        type: 'stroke_segment',
        senderId: 'artist-1',
        turnIndex: 2,
        seq: 1,
        strokeId: 's1',
        tool: 'pen',
        color: '#6654f5',
        width: 9,
        points: tooManyPoints,
      },
      ctx,
    ),
    null,
  )

  // 4) Arbitrary non-palette color & excessive brush width sanitized cleanly
  const valid = validateDrawBroadcastPacket(
    {
      type: 'stroke_segment',
      senderId: 'artist-1',
      turnIndex: 2,
      seq: 5,
      strokeId: 's-ok',
      tool: 'pen',
      color: 'javascript:alert(1)',
      width: 999,
      points: [{ x: 0.25, y: 0.75, p: 4 }],
    },
    ctx,
  )
  assert.ok(valid && valid.type === 'stroke_segment')
  assert.equal(valid.color, '#111827')
  assert.equal(valid.width, clampStrokeWidth(999))
  assert.equal(valid.points[0].p, 1.5)
  assert.equal(sanitizeStrokeColor('#ec4899', 'eraser'), '#ffffff')

  // 5) Rate limiter blocks flood above SK_MAX_DRAW_EVENTS_PER_SEC
  const limiter = new DrawRateLimiter()
  for (let i = 0; i < SK_MAX_DRAW_EVENTS_PER_SEC; i++) {
    assert.ok(
      validateDrawBroadcastPacket(
        {
          type: 'stroke_segment',
          senderId: 'artist-1',
          turnIndex: 2,
          seq: i,
          strokeId: 's1',
          tool: 'pen',
          color: '#111827',
          width: 4,
          points: [{ x: 0.1, y: 0.1 }],
        },
        { ...ctx, rateLimiter: limiter, nowMs: 10_000 },
      ),
    )
  }
  assert.equal(
    validateDrawBroadcastPacket(
      {
        type: 'stroke_segment',
        senderId: 'artist-1',
        turnIndex: 2,
        seq: 99,
        strokeId: 's1',
        tool: 'pen',
        color: '#111827',
        width: 4,
        points: [{ x: 0.1, y: 0.1 }],
      },
      { ...ctx, rateLimiter: limiter, nowMs: 10_100 },
    ),
    null,
  )
})

test('SkribblPixiStage tracks bounded strokes, undo, clear, and idempotent destroy safely', () => {
  const stage = new SkribblPixiStage()

  for (let i = 0; i < SK_MAX_STROKES_PER_TURN + 10; i++) {
    stage.appendSegment({
      strokeId: `s-${i}`,
      turnIndex: 0,
      tool: 'pen',
      color: '#6654f5',
      width: 9,
      points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }],
    })
  }
  assert.equal(stage.getStrokeCount(), SK_MAX_STROKES_PER_TURN, 'Evicts oldest stroke past cap')

  const undone = stage.undo()
  assert.equal(undone, `s-${SK_MAX_STROKES_PER_TURN + 9}`)
  assert.equal(stage.getStrokeCount(), SK_MAX_STROKES_PER_TURN - 1)

  stage.clear()
  assert.equal(stage.getStrokeCount(), 0)

  stage.replaceAllStrokes([
    {
      strokeId: 'restored-1',
      turnIndex: 1,
      tool: 'pen',
      color: '#22c55e',
      width: 16,
      points: [{ x: 0.2, y: 0.2 }],
    },
  ])
  assert.equal(stage.getStrokesSnapshot().length, 1)

  // Calling destroy repeatedly must not throw and clears internal state
  stage.destroy()
  stage.destroy()
  assert.equal(stage.getStrokeCount(), 0)
})

test('Monotonic eventSeq, timer skew math, guess normalization, and shared SFX audio work properly', () => {
  const snap4 = makeSkSnapshot({ eventSeq: 4 })
  const snap3 = makeSkSnapshot({ eventSeq: 3 })
  assert.equal(shouldAcceptSkSnapshot(4, snap4), true)
  assert.equal(shouldAcceptSkSnapshot(4, snap3), false)

  const offset = computeSkClockOffsetMs('2026-12-14T18:00:05.000Z', Date.parse('2026-12-14T18:00:00.000Z'))
  assert.equal(offset, 5000)
  assert.equal(
    computeSkRemainingMs('2026-12-14T18:00:25.000Z', offset, Date.parse('2026-12-14T18:00:10.000Z')),
    10_000,
  )

  assert.equal(normalizeGuessText('  Chai-Tapri!! '), 'chaitapri')
  assert.equal(maskPracticeWord('chai tapri', 0), '_ _ _ _ / _ _ _ _ _')

  // Shared GameAudioManager mute sync
  const prevMuted = isGameSfxMuted()
  setSkSfxMuted(true)
  assert.equal(isGameSfxMuted(), true)
  assert.equal(isSkSfxMuted(), true)
  setGameSfxMuted(false)
  assert.equal(isSkSfxMuted(), false)
  playSkRoundCountdownSfx()
  playSkCorrectGuessSfx(1)
  playSkTimerWarningSfx()
  playSkRoundCompleteSfx(true)
  playSkVictorySfx()
  setGameSfxMuted(prevMuted)
})

test('Realtime controller safely no-ops and cleans up without Supabase, and Skribbl UI enforces word secrecy on SSR', async () => {
  const transport = subscribeSkRoom({
    roomId: 'r-1',
    userId: 'u-1',
    getAuthorityContext: () => ({ artistId: null, turnIndex: 0, status: 'lobby' }),
    getArtistStrokesForSync: () => [],
    onSnapshot: () => {},
    onDrawPacket: () => {},
  })
  transport.dispose()
  transport.dispose()

  const { default: SkribblArena } = await import('./components/SkribblArena')
  const { default: SkribblLobby } = await import('./components/SkribblLobby')
  const { default: SkribblSummary } = await import('./components/SkribblSummary')

  // Guesser view must NEVER receive or render the secret word during drawing
  const guesserHtml = renderToStaticMarkup(
    createElement(SkribblArena, {
      snapshot: makeSkSnapshot(),
      currentUserId: 'u-host',
      secretWord: null,
      onlineUserIds: new Set(['u-host', 'u-artist']),
      reducedMotion: false,
      muted: false,
      realtimeStatus: 'subscribed',
      canvasHandleRef: { current: null },
      onToggleMute: () => {},
      onEmitDrawPacket: () => {},
      onSubmitGuess: async () => null,
      onTriggerTick: async () => {},
      onClaimHost: async () => {},
      onLeaveRoom: async () => {},
    }),
  )
  assert.ok(guesserHtml.includes('_ _ _ _ _ _'))
  assert.ok(!guesserHtml.includes('YOUR SECRET WORD'))

  // Artist view receives their secret word and drawing tools
  const artistHtml = renderToStaticMarkup(
    createElement(SkribblArena, {
      snapshot: makeSkSnapshot(),
      currentUserId: 'u-artist',
      secretWord: 'samosa',
      onlineUserIds: new Set(['u-host', 'u-artist']),
      reducedMotion: false,
      muted: false,
      realtimeStatus: 'subscribed',
      canvasHandleRef: { current: null },
      onToggleMute: () => {},
      onEmitDrawPacket: () => {},
      onSubmitGuess: async () => null,
      onTriggerTick: async () => {},
      onClaimHost: async () => {},
      onLeaveRoom: async () => {},
    }),
  )
  assert.ok(artistHtml.includes('SAMOSA'))
  assert.ok(artistHtml.includes('Drawing tools'))

  const lobbyHtml = renderToStaticMarkup(
    createElement(SkribblLobby, {
      snapshot: makeSkSnapshot({ status: 'lobby', roundCount: 3 }),
      currentUserId: 'u-host',
      onlineUserIds: new Set(['u-host', 'u-artist']),
      busyAction: null,
      notify: () => {},
      onToggleReady: async () => {},
      onUpdateSettings: async () => {},
      onStartMatch: async () => {},
      onLeaveOrKick: async () => {},
      onClaimHost: async () => {},
      onLoadFriends: async () => [],
      onSendInvites: async () => {},
    }),
  )
  assert.ok(lobbyHtml.includes('SK7M2P9'))

  const summaryHtml = renderToStaticMarkup(
    createElement(SkribblSummary, {
      snapshot: makeSkSnapshot({
        status: 'finished',
        xpAwarded: true,
        players: makeSkSnapshot().players.map((p, idx) => ({
          ...p,
          xpEarned: idx === 0 ? 110 : 50,
        })),
      }),
      currentUserId: 'u-host',
      busyAction: null,
      onRematch: async () => {},
      onExit: () => {},
    }),
  )
  assert.ok(summaryHtml.includes('+110 CAMPUS XP Credited'))
})

test('Migration 0107 enforces secret word isolation, server scoring, host failover, and idempotent XP rewards', () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'supabase', 'migrations', '0107_skribbl_campus_core.sql'),
    'utf8',
  )
  // Secret table isolated with zero client SELECT grant
  assert.ok(sql.includes('create table if not exists public.sk_room_secrets'))
  assert.ok(sql.includes('revoke all on table') && sql.includes('public.sk_room_secrets'))
  assert.ok(!sql.includes('grant select on table\n  public.sk_room_secrets'))
  assert.ok(!sql.includes('create policy sk_room_secrets'))

  // Artist-only secret lookup & guess submission protections
  assert.ok(sql.includes('v_room.status <> \'drawing\' or v_room.current_artist_id <> v_user'))
  assert.ok(sql.includes('v_room.current_artist_id = v_user'))
  assert.ok(sql.includes('if v_player.has_guessed then'))
  assert.ok(sql.includes('sk_edit_distance_le1'))

  // Shared progression & idempotent XP guard
  assert.ok(sql.includes('if not v_room.xp_awarded then'))
  assert.ok(sql.includes('update public.game_statistics'))
  assert.ok(sql.includes('perform public.lb_award'))

  // Phase 1.5 hardened security & runtime SQL fixes
  assert.ok(!sql.includes('extensions.gen_random_'), 'Must not rely on extensions.gen_random_*')
  assert.ok(sql.includes('pg_catalog.gen_random_uuid()'))
  assert.ok(sql.includes('is_kicked'))
  assert.ok(sql.includes('v_joined_by_code'))
  assert.ok(sql.includes('for update of r skip locked'))
  assert.ok(sql.includes('v_any_scored := (v_top_score > 0)'))
  assert.ok(sql.includes('match_no = match_no + 1'))
  assert.ok(sql.includes("'not_enough_players'"))
})

test('Dual-client subscribeSkRoom synchronizes drawing, blocks spoofing, restores canvas on resume, and ejects removed players', async () => {
  type Handler = { type: string; filterKey?: string; cb: (payload?: unknown) => void }
  const topics = new Map<string, Set<{ userKey: string; handlers: Handler[]; subscribed: boolean }>>()
  const removedChannels: unknown[] = []

  function createBusClient(userKey: string) {
    return {
      channel(topic: string) {
        const entry = { userKey, handlers: [] as Handler[], subscribed: false }
        if (!topics.has(topic)) topics.set(topic, new Set())
        topics.get(topic)!.add(entry)
        const ch = {
          on(type: string, opts: { event?: string } | Record<string, unknown>, cb: (payload?: unknown) => void) {
            const eventName = typeof (opts as { event?: string }).event === 'string' ? (opts as { event: string }).event : '*'
            entry.handlers.push({ type, filterKey: eventName, cb })
            return ch
          },
          subscribe(cb?: (status: string) => void) {
            entry.subscribed = true
            queueMicrotask(() => cb?.('SUBSCRIBED'))
            return ch
          },
          track() {
            return Promise.resolve('ok')
          },
          untrack() {
            return Promise.resolve('ok')
          },
          presenceState() {
            const state: Record<string, Array<{ userId: string }>> = {}
            for (const peer of topics.get(topic) ?? []) {
              if (peer.subscribed) state[peer.userKey] = [{ userId: peer.userKey }]
            }
            return state
          },
          send(msg: { type: string; event: string; payload: Record<string, unknown> }) {
            for (const peer of topics.get(topic) ?? []) {
              if (!peer.subscribed || peer.userKey === userKey) continue
              for (const h of peer.handlers) {
                if (h.type === msg.type && h.filterKey === msg.event) {
                  h.cb({ payload: msg.payload })
                }
              }
            }
            return Promise.resolve('ok')
          },
          _topic: topic,
          _entry: entry,
        }
        return ch
      },
      removeChannel(ch: { _topic: string; _entry: { userKey: string; handlers: Handler[]; subscribed: boolean } }) {
        topics.get(ch._topic)?.delete(ch._entry)
        removedChannels.push(ch)
        return Promise.resolve('ok')
      },
    }
  }

  let sharedSnap = makeSkSnapshot({ status: 'drawing', currentArtistId: 'u-artist', currentTurnIndex: 2, eventSeq: 10 })
  const stageArtist = new SkribblPixiStage()
  const stageGuesser = new SkribblPixiStage()

  let pauseB: (() => void) | null = null
  let resumeB: (() => void) | null = null
  let kickedMessage: string | null = null
  let kickTarget = false

  const ctrlA = subscribeSkRoom({
    roomId: 'room-live',
    userId: 'u-artist',
    realtimeClient: createBusClient('u-artist') as never,
    fetchSnapshot: async () => sharedSnap,
    tickRoom: async () => sharedSnap,
    subscribePause: () => () => {},
    subscribeResume: () => () => {},
    getAuthorityContext: () => ({
      artistId: sharedSnap.currentArtistId,
      turnIndex: sharedSnap.currentTurnIndex,
      status: sharedSnap.status,
    }),
    getArtistStrokesForSync: () => stageArtist.getStrokesSnapshot(),
    onSnapshot: next => {
      sharedSnap = next
    },
    onDrawPacket: () => {},
  })

  const ctrlB = subscribeSkRoom({
    roomId: 'room-live',
    userId: 'u-guesser',
    realtimeClient: createBusClient('u-guesser') as never,
    fetchSnapshot: async () => sharedSnap,
    tickRoom: async () => {
      if (kickTarget) throw new Error('Join room first.')
      return sharedSnap
    },
    subscribePause: cb => {
      pauseB = cb
      return () => {
        pauseB = null
      }
    },
    subscribeResume: cb => {
      resumeB = cb
      return () => {
        resumeB = null
      }
    },
    getAuthorityContext: () => ({
      artistId: sharedSnap.currentArtistId,
      turnIndex: sharedSnap.currentTurnIndex,
      status: sharedSnap.status,
    }),
    getArtistStrokesForSync: () => [],
    onSnapshot: () => {},
    onDrawPacket: pkt => {
      if (pkt.type === 'stroke_segment') {
        stageGuesser.appendSegment(pkt)
      } else if (pkt.type === 'canvas_sync') {
        stageGuesser.replaceAllStrokes(pkt.strokes)
      }
    },
    onMembershipLost: reason => {
      kickedMessage = reason
    },
  })

  await new Promise(r => setTimeout(r, 45))

  try {
    // 1) Artist sends valid stroke_segment -> Guesser receives & stores stroke cleanly
    const validSeg = {
      type: 'stroke_segment' as const,
      senderId: 'u-artist',
      turnIndex: 2,
      seq: 1,
      strokeId: 's-live-1',
      tool: 'pen' as const,
      color: '#6654f5',
      width: 9,
      points: [{ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.7 }],
    }
    stageArtist.appendSegment(validSeg)
    ctrlA.sendDrawPacket(validSeg)
    assert.equal(stageGuesser.getStrokeCount(), 1)

    // 2) Spoofed packet from non-artist on guesser side fails validation cleanly
    ctrlB.sendDrawPacket({
      ...validSeg,
      senderId: 'u-guesser',
      strokeId: 's-spoof',
    })
    assert.equal(stageArtist.getStrokeCount(), 1)

    // 3) Reconnect / resume triggers canvas_sync_req -> Artist replays full canvas onto cleared Guesser stage
    stageGuesser.clear()
    assert.equal(stageGuesser.getStrokeCount(), 0)
    pauseB!()
    resumeB!()
    await new Promise(r => setTimeout(r, 60))
    assert.equal(stageGuesser.getStrokeCount(), 1, 'Resume must recover live artist strokes via canvas_sync')

    // 4) Kicked player triggers onMembershipLost even when skTickRoom responds 'Join room first.'
    kickTarget = true
    await ctrlB.forceTick()
    assert.equal(kickedMessage, 'Join room first.')
  } finally {
    ctrlA.dispose()
    ctrlB.dispose()
    stageArtist.destroy()
    stageGuesser.destroy()
  }
  assert.equal(removedChannels.length, 2, 'Dispose must remove both channels cleanly')
  assert.equal(topics.get('sk-room:room-live')?.size ?? 0, 0)
})

test('SkribblPixiStage gracefully falls back to Canvas2D vector rendering if WebGL is unavailable', async () => {
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancel = globalThis.cancelAnimationFrame
  ;(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: () => void) => {
    cb()
    return 1
  }
  ;(globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = () => {}

  const drawOps: string[] = []
  const fakeCtx = {
    canvas: { width: 640, height: 480 },
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    lineCap: '',
    lineJoin: '',
    save: () => drawOps.push('save'),
    setTransform: () => {},
    fillRect: () => drawOps.push('clear'),
    scale: () => {},
    beginPath: () => {},
    moveTo: () => drawOps.push('moveTo'),
    lineTo: () => drawOps.push('lineTo'),
    quadraticCurveTo: () => drawOps.push('quad'),
    arc: () => drawOps.push('arc'),
    fill: () => drawOps.push('fill'),
    stroke: () => drawOps.push('stroke'),
    restore: () => drawOps.push('restore'),
  }
  const fakeCanvas = {
    width: 640,
    height: 480,
    addEventListener: () => {},
    removeEventListener: () => {},
    getContext: (kind: string) => (kind === '2d' ? fakeCtx : null),
  } as unknown as HTMLCanvasElement

  try {
    const stage = new SkribblPixiStage()
    // Headless Node canvas throws on WebGL init, triggering automatic 2D fallback cleanly
    await stage.init(fakeCanvas, 480, 360, false)
    assert.equal(stage.isUsingFallbackRenderer(), true)

    stage.appendSegment({
      strokeId: 'fb-1',
      turnIndex: 0,
      tool: 'pen',
      color: '#6654f5',
      width: 9,
      points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }, { x: 0.8, y: 0.2 }],
    })
    assert.ok(drawOps.includes('quad'))
    assert.ok(drawOps.includes('stroke'))

    stage.resize(640, 480)
    assert.equal(fakeCanvas.width, 640)
    assert.equal(fakeCanvas.height, 480)

    stage.undo()
    assert.equal(stage.getStrokeCount(), 0)
    stage.destroy()
  } finally {
    ;(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = prevRaf
    ;(globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = prevCancel
  }
})

test('skRealtime throttles canvas_sync_req responses to block broadcast amplification floods', async () => {
  type Handler = (payload: unknown) => void
  const handlers = new Map<string, Handler>()
  let canvasSyncCount = 0

  const fakeClient = {
    channel() {
      return {
        on(kind: string, filter: { event?: string }, cb: Handler) {
          handlers.set(`${kind}:${filter.event ?? '*'}`, cb)
          return this
        },
        subscribe(cb: (s: string) => void) {
          setTimeout(() => cb('SUBSCRIBED'), 5)
          return this
        },
        track() {
          return Promise.resolve('ok')
        },
        untrack() {
          return Promise.resolve('ok')
        },
        presenceState() {
          return {}
        },
        send(packet: { event: string; payload?: { type?: string } }) {
          if (packet.event === 'sk_draw' && packet.payload?.type === 'canvas_sync') {
            canvasSyncCount += 1
          }
          return Promise.resolve('ok')
        },
      }
    },
    removeChannel() {
      return Promise.resolve('ok')
    },
  } as unknown as NonNullable<Parameters<typeof subscribeSkRoom>[0]['realtimeClient']>

  const ctrl = subscribeSkRoom({
    roomId: 'room-flood',
    userId: 'u-artist',
    realtimeClient: fakeClient,
    fetchSnapshot: async () => makeSkSnapshot({ id: 'room-flood', currentArtistId: 'u-artist', currentTurnIndex: 1 }),
    tickRoom: async () => makeSkSnapshot({ id: 'room-flood', currentArtistId: 'u-artist', currentTurnIndex: 1 }),
    subscribePause: () => () => {},
    subscribeResume: () => () => {},
    getAuthorityContext: () => ({ status: 'drawing', artistId: 'u-artist', turnIndex: 1 }),
    getArtistStrokesForSync: () => [
      {
        strokeId: 's1',
        turnIndex: 1,
        tool: 'pen',
        color: '#6654f5',
        width: 8,
        points: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.6 }],
      },
    ],
    onSnapshot: () => {},
    onDrawPacket: () => {},
  })

  await new Promise(r => setTimeout(r, 20))
  const reqHandler = handlers.get('broadcast:sk_canvas_sync_req')
  assert.ok(reqHandler)

  // Self-triggered request is ignored
  reqHandler({ payload: { requesterId: 'u-artist', turnIndex: 1 } })
  assert.equal(canvasSyncCount, 0)

  // Burst of 5 peer requests within 2000ms emits only 1 sync reply
  for (let i = 0; i < 5; i += 1) {
    reqHandler({ payload: { requesterId: 'u-guesser', turnIndex: 1 } })
  }
  assert.equal(canvasSyncCount, 1)

  ctrl.dispose()
})
