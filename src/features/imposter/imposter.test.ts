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
import { parseImpHashLaunch } from './api/impLaunchStorage'
import { subscribeImpRoom } from './api/impRealtime'
import {
  isImpSfxMuted,
  playImpClueSendSfx,
  playImpEliminationSfx,
  playImpPhaseShiftSfx,
  playImpRoleRevealSfx,
  playImpTickSfx,
  playImpVictorySfx,
  playImpVoteCastSfx,
  setImpSfxMuted,
} from './audio/impSoundEngine'
import type { ImpMySecret, ImpPlayer, ImpRoomSnapshot } from './types'
import {
  computeImpClockOffsetMs,
  computeImpRemainingMs,
  evaluateImposterWinCondition,
  formatImpCategory,
  isValidImpRoomCode,
  normalizeImpRoomCode,
  normalizeImpText,
  resolveVotesDeterministic,
  safeImposterCount,
  shouldAcceptImpSnapshot,
} from './utils/imposterRules'

const renderToStaticMarkup = renderHtml as (el: ReactElement) => string

function makeImpSnapshot(overrides: Partial<ImpRoomSnapshot> = {}): ImpRoomSnapshot {
  const now = Date.now()
  return {
    id: 'imp-room-1',
    code: 'IMP7K29',
    hostId: 'u-host',
    visibility: 'private',
    mode: 'classic',
    status: 'clue_round',
    minPlayers: 4,
    maxPlayers: 10,
    imposterCountSetting: 0,
    effectiveImposters: 1,
    revealCategory: true,
    finalGuessEnabled: true,
    clueTimeSec: 35,
    discussionTimeSec: 60,
    voteTimeSec: 30,
    currentRound: 1,
    currentClueIndex: 1,
    currentClueUserId: 'u-p2',
    wordCategory: 'campus_locations',
    eliminatedUserId: null,
    eliminatedRole: null,
    voteOutcome: null,
    voteTally: [],
    finalGuessUserId: null,
    finalGuessText: null,
    revealedWord: null,
    winnerSide: null,
    winReason: null,
    phaseStartedAt: new Date(now - 5_000).toISOString(),
    phaseEndsAt: new Date(now + 30_000).toISOString(),
    xpAwarded: false,
    canClaimHost: false,
    matchNo: 1,
    eventSeq: 5,
    serverNow: new Date(now).toISOString(),
    players: [
      {
        id: 'ip-1',
        userId: 'u-host',
        displayName: 'Host Crew',
        username: 'hostcrew',
        avatarUrl: null,
        seatIndex: 1,
        isHost: true,
        isReady: true,
        isEliminated: false,
        revealedRole: null,
        hasSubmittedClue: true,
        hasVoted: false,
        xpEarned: 0,
        isActive: true,
        connectionState: 'online',
        lastHeartbeatAt: new Date(now).toISOString(),
      },
      {
        id: 'ip-2',
        userId: 'u-p2',
        displayName: 'Agent Suspect',
        username: 'suspect2',
        avatarUrl: null,
        seatIndex: 2,
        isHost: false,
        isReady: true,
        isEliminated: false,
        revealedRole: null,
        hasSubmittedClue: false,
        hasVoted: false,
        xpEarned: 0,
        isActive: true,
        connectionState: 'online',
        lastHeartbeatAt: new Date(now).toISOString(),
      },
      {
        id: 'ip-3',
        userId: 'u-p3',
        displayName: 'Alex Campus',
        username: 'alex3',
        avatarUrl: null,
        seatIndex: 3,
        isHost: false,
        isReady: true,
        isEliminated: false,
        revealedRole: null,
        hasSubmittedClue: false,
        hasVoted: false,
        xpEarned: 0,
        isActive: true,
        connectionState: 'online',
        lastHeartbeatAt: new Date(now).toISOString(),
      },
      {
        id: 'ip-4',
        userId: 'u-p4',
        displayName: 'Sam Scholar',
        username: 'sam4',
        avatarUrl: null,
        seatIndex: 4,
        isHost: false,
        isReady: true,
        isEliminated: false,
        revealedRole: null,
        hasSubmittedClue: false,
        hasVoted: false,
        xpEarned: 0,
        isActive: true,
        connectionState: 'online',
        lastHeartbeatAt: new Date(now).toISOString(),
      },
    ],
    clues: [
      {
        id: 'c-1',
        roundNo: 1,
        turnIndex: 0,
        userId: 'u-host',
        authorName: 'Host Crew',
        clueText: 'Quiet floors',
        createdAt: new Date(now - 2_000).toISOString(),
      },
    ],
    messages: [],
    ...overrides,
  }
}

test('Imposter count bounds enforce safe limits for 4-10 players', () => {
  assert.equal(safeImposterCount(4, 0), 1)
  assert.equal(safeImposterCount(5, 2), 1, '4-6 players must strictly cap at 1 Imposter')
  assert.equal(safeImposterCount(6, 2), 1)
  assert.equal(safeImposterCount(7, 0), 2, '7-10 players default to 2 Imposters')
  assert.equal(safeImposterCount(8, 1), 1, 'Host can intentionally choose 1 Imposter at 7+ players')
  assert.equal(safeImposterCount(10, 2), 2)
})

test('Deterministic vote resolver ignores self-votes, keeps latest choice, and never eliminates on tie', () => {
  // Self-votes stripped; if only self-votes -> no_votes
  const selfOnly = resolveVotesDeterministic([{ voterId: 'u1', targetId: 'u1' }])
  assert.equal(selfOnly.outcome, 'no_votes')
  assert.equal(selfOnly.eliminatedUserId, null)

  // Latest ballot update before deadline wins cleanly
  const changedVote = resolveVotesDeterministic([
    { voterId: 'u1', targetId: 'u2' },
    { voterId: 'u1', targetId: 'u3' },
    { voterId: 'u2', targetId: 'u3' },
    { voterId: 'u4', targetId: 'u2' },
  ])
  assert.equal(changedVote.outcome, 'eliminated')
  assert.equal(changedVote.eliminatedUserId, 'u3')

  // Tie between two targets skips elimination instead of random coin flip
  const strictTie = resolveVotesDeterministic([
    { voterId: 'u1', targetId: 'u3' },
    { voterId: 'u2', targetId: 'u3' },
    { voterId: 'u3', targetId: 'u2' },
    { voterId: 'u4', targetId: 'u2' },
  ])
  assert.equal(strictTie.outcome, 'tie_skip')
  assert.equal(strictTie.eliminatedUserId, null)
  assert.equal(strictTie.tally.length, 2)
})

test('Win condition parity evaluates Crew victory, Imposter parity win, and disconnect safety', () => {
  assert.equal(
    evaluateImposterWinCondition([
      { role: 'crew', isAlive: true, isConnected: true },
      { role: 'crew', isAlive: true, isConnected: true },
      { role: 'imposter', isAlive: false, isConnected: true },
    ]),
    'crew',
  )

  // 1 imposter vs 1 alive crewmate -> parity -> imposters win
  assert.equal(
    evaluateImposterWinCondition([
      { role: 'crew', isAlive: true, isConnected: true },
      { role: 'crew', isAlive: false, isConnected: true },
      { role: 'imposter', isAlive: true, isConnected: true },
    ]),
    'imposters',
  )

  // 1 imposter vs 2 alive connected crew -> game continues
  assert.equal(
    evaluateImposterWinCondition([
      { role: 'crew', isAlive: true, isConnected: true },
      { role: 'crew', isAlive: true, isConnected: true },
      { role: 'imposter', isAlive: true, isConnected: true },
    ]),
    null,
  )

  // Disconnected crew reduces alive parity
  assert.equal(
    evaluateImposterWinCondition([
      { role: 'crew', isAlive: true, isConnected: true },
      { role: 'crew', isAlive: true, isConnected: false },
      { role: 'imposter', isAlive: true, isConnected: true },
    ]),
    'imposters',
  )
})

test('Deep-link parser, room code validation, text normalization, clock sync & eventSeq monotonicity', () => {
  assert.equal(normalizeImpRoomCode('  hmp-7k2_9 '), 'HMP7K29')
  assert.equal(isValidImpRoomCode('HMP7K29'), true)
  assert.equal(isValidImpRoomCode('HMP0O1I'), false, 'Ambiguous 0/O/1/I characters must be rejected')
  assert.equal(isValidImpRoomCode('ABC'), false)

  const codeLaunch = parseImpHashLaunch('#game/imp/hmp7k29')
  assert.ok(codeLaunch && codeLaunch.kind === 'room_code' && codeLaunch.code === 'HMP7K29')

  const inviteLaunch = parseImpHashLaunch('#game/imp-invite/11111111-2222-4333-8444-555555555555')
  assert.ok(inviteLaunch && inviteLaunch.kind === 'invite')
  assert.equal(parseImpHashLaunch('#game/imp-invite/not-a-uuid'), null)

  assert.equal(normalizeImpText('  Library - 3rd Floor! '), 'library3rdfloor')
  assert.equal(formatImpCategory('campus_locations'), 'Campus Locations')

  const baseNow = 1_750_000_000_000
  const offset = computeImpClockOffsetMs(new Date(baseNow + 4_000).toISOString(), baseNow)
  assert.equal(offset, 4_000)
  const left = computeImpRemainingMs(new Date(baseNow + 24_000).toISOString(), offset, baseNow + 10_000)
  assert.equal(left, 10_000)

  assert.equal(shouldAcceptImpSnapshot(10, makeImpSnapshot({ eventSeq: 9 })), false)
  assert.equal(shouldAcceptImpSnapshot(10, makeImpSnapshot({ eventSeq: 10 })), true)
  assert.equal(shouldAcceptImpSnapshot(10, makeImpSnapshot({ eventSeq: 12 })), true)
})

test('Shared GameAudioManager mute sync & Imposter manifest registration preserve ecosystem contracts', () => {
  assert.equal(GAME_MANIFEST.imposter.key, 'imposter')
  assert.ok(GAME_MANIFEST.truth_or_dare)
  assert.ok(GAME_MANIFEST.skribbl)
  assert.ok(GAME_MANIFEST.manhunt)

  const prevMuted = isGameSfxMuted()
  try {
    setImpSfxMuted(true)
    assert.equal(isGameSfxMuted(), true)
    assert.equal(isImpSfxMuted(), true)
    setImpSfxMuted(false)
    assert.equal(isGameSfxMuted(), false)

    // Safe to call in headless Node without AudioContext
    playImpRoleRevealSfx(true)
    playImpRoleRevealSfx(false)
    playImpPhaseShiftSfx()
    playImpClueSendSfx()
    playImpTickSfx()
    playImpVoteCastSfx()
    playImpEliminationSfx(true)
    playImpVictorySfx(true)
  } finally {
    setGameSfxMuted(prevMuted)
  }
})

test('ImposterArena strictly isolates secret word from Imposter while showing it cleanly to Crewmate', async () => {
  const { default: ImposterArena } = await import('./components/ImposterArena')
  const { default: ImposterResults } = await import('./components/ImposterResults')

  const snap = makeImpSnapshot({ status: 'clue_round', revealedWord: null })
  const crewSecret: ImpMySecret = {
    matchNo: 1,
    myRole: 'crew',
    secretWord: 'Central Library',
    wordCategory: 'campus_locations',
    teammates: [],
  }
  const imposterSecret: ImpMySecret = {
    matchNo: 1,
    myRole: 'imposter',
    secretWord: null,
    wordCategory: 'campus_locations',
    teammates: [],
  }

  const crewHtml = renderToStaticMarkup(
    createElement(ImposterArena, {
      snapshot: snap,
      secret: crewSecret,
      currentUserId: 'u-host',
      onlineUserIds: new Set(['u-host', 'u-p2']),
      busyAction: null,
      notify: () => {},
      onSubmitClue: async () => {},
      onSendChat: async () => {},
      onSubmitVote: async () => {},
      onSubmitFinalGuess: async () => {},
      onClaimHost: async () => {},
      onLeave: async () => {},
      onForceTick: async () => {},
    }),
  )
  assert.ok(crewHtml.includes('SECRET WORD'))
  assert.ok(crewHtml.includes('CENTRAL LIBRARY'))

  // Cinematic role_reveal renders classified briefing headline & hides Imposter word
  const revealCrewHtml = renderToStaticMarkup(
    createElement(ImposterArena, {
      snapshot: makeImpSnapshot({ status: 'role_reveal' }),
      secret: crewSecret,
      currentUserId: 'u-host',
      onlineUserIds: new Set(['u-host', 'u-p2']),
      busyAction: null,
      notify: () => {},
      onSubmitClue: async () => {},
      onSendChat: async () => {},
      onSubmitVote: async () => {},
      onSubmitFinalGuess: async () => {},
      onClaimHost: async () => {},
      onLeave: async () => {},
      onForceTick: async () => {},
    }),
  )
  assert.ok(revealCrewHtml.includes('CREWMATE BRIEFING'))
  assert.ok(revealCrewHtml.includes('CENTRAL LIBRARY'))

  const imposterHtml = renderToStaticMarkup(
    createElement(ImposterArena, {
      snapshot: snap,
      secret: imposterSecret,
      currentUserId: 'u-p2',
      onlineUserIds: new Set(['u-host', 'u-p2']),
      busyAction: null,
      notify: () => {},
      onSubmitClue: async () => {},
      onSendChat: async () => {},
      onSubmitVote: async () => {},
      onSubmitFinalGuess: async () => {},
      onClaimHost: async () => {},
      onLeave: async () => {},
      onForceTick: async () => {},
    }),
  )
  assert.ok(imposterHtml.includes('YOU ARE THE IMPOSTER'))
  assert.equal(imposterHtml.includes('CENTRAL LIBRARY'), false, 'Imposter HTML must never contain secret word')
  assert.ok(imposterHtml.includes('YOUR TRANSMISSION'))

  // Discussion & Vote Reveal phases render cleanly
  const discussHtml = renderToStaticMarkup(
    createElement(ImposterArena, {
      snapshot: makeImpSnapshot({
        status: 'discussion',
        messages: [
          {
            id: 'm1',
            roundNo: 1,
            userId: 'u-p3',
            authorName: 'Alex Campus',
            kind: 'chat',
            message: 'Suspicious clue!',
            createdAt: new Date().toISOString(),
          },
        ],
      }),
      secret: crewSecret,
      currentUserId: 'u-host',
      onlineUserIds: new Set(['u-host', 'u-p3']),
      busyAction: null,
      notify: () => {},
      onSubmitClue: async () => {},
      onSendChat: async () => {},
      onSubmitVote: async () => {},
      onSubmitFinalGuess: async () => {},
      onClaimHost: async () => {},
      onLeave: async () => {},
      onForceTick: async () => {},
    }),
  )
  assert.ok(discussHtml.includes('INTERROGATION FEED'))
  assert.ok(discussHtml.includes('Suspicious clue!'))

  const revealVoteHtml = renderToStaticMarkup(
    createElement(ImposterArena, {
      snapshot: makeImpSnapshot({
        status: 'vote_reveal',
        voteOutcome: 'tie_skip',
        voteTally: [{ targetUserId: 'u-p2', targetName: 'Agent Suspect', votes: 2 }],
      }),
      secret: crewSecret,
      currentUserId: 'u-host',
      onlineUserIds: new Set(['u-host', 'u-p2']),
      busyAction: null,
      notify: () => {},
      onSubmitClue: async () => {},
      onSendChat: async () => {},
      onSubmitVote: async () => {},
      onSubmitFinalGuess: async () => {},
      onClaimHost: async () => {},
      onLeave: async () => {},
      onForceTick: async () => {},
    }),
  )
  assert.ok(revealVoteHtml.includes('Vote Tied'))

  // Self-vote prevention on Voting screen: current user is never rendered as a vote button
  const votingSnap = makeImpSnapshot({ status: 'voting' })
  const votingHtml = renderToStaticMarkup(
    createElement(ImposterArena, {
      snapshot: votingSnap,
      secret: crewSecret,
      currentUserId: 'u-host',
      onlineUserIds: new Set(['u-host', 'u-p2', 'u-p3', 'u-p4']),
      busyAction: null,
      notify: () => {},
      onSubmitClue: async () => {},
      onSendChat: async () => {},
      onSubmitVote: async () => {},
      onSubmitFinalGuess: async () => {},
      onClaimHost: async () => {},
      onLeave: async () => {},
      onForceTick: async () => {},
    }),
  )
  assert.equal(votingHtml.includes('>Host Crew</strong>'), false, 'Voting ballot must never allow self-vote')
  assert.ok(votingHtml.includes('>Agent Suspect</strong>'))

  // Results cleanly reveal word & winner after match concludes
  const resultsSnap = makeImpSnapshot({
    status: 'results',
    winnerSide: 'crew',
    revealedWord: 'Central Library',
    winReason: 'All Imposters eliminated by vote.',
  })
  const resultsHtml = renderToStaticMarkup(
    createElement(ImposterResults, {
      snapshot: resultsSnap,
      currentUserId: 'u-host',
      busyAction: null,
      onRematch: async () => {},
      onExit: () => {},
    }),
  )
  assert.ok(resultsHtml.includes('Crewmates Win!'))
  assert.ok(resultsHtml.includes('CENTRAL LIBRARY'))
})

test('Multi-client subscribeImpRoom handles reconnect sync, pause/resume, kick ejection, and channel cleanup', async () => {
  type Handler = (payload: unknown) => void
  const topics = new Map<string, Set<{ handlers: Map<string, Handler>; presence: Record<string, Array<{ userId: string }>> }>>()
  const removedChannels: string[] = []

  const fakeClient = {
    channel(topic: string) {
      const ch = {
        topic,
        handlers: new Map<string, Handler>(),
        presence: {} as Record<string, Array<{ userId: string }>>,
        on(kind: string, filter: { event?: string }, cb: Handler) {
          this.handlers.set(`${kind}:${filter.event ?? '*'}`, cb)
          return this
        },
        subscribe(cb: (status: string) => void) {
          if (!topics.has(topic)) topics.set(topic, new Set())
          topics.get(topic)!.add(ch)
          setTimeout(() => cb('SUBSCRIBED'), 5)
          return this
        },
        track(data: { userId: string }) {
          this.presence[data.userId] = [data]
          for (const peer of topics.get(topic) ?? []) {
            peer.presence = { ...peer.presence, ...this.presence }
            peer.handlers.get('presence:sync')?.({})
          }
          return Promise.resolve('ok')
        },
        untrack() {
          return Promise.resolve('ok')
        },
        presenceState() {
          return this.presence
        },
        send(packet: { type: string; event: string; payload: unknown }) {
          for (const peer of topics.get(topic) ?? []) {
            if (peer !== ch) {
              peer.handlers.get(`${packet.type}:${packet.event}`)?.(packet)
            }
          }
          return Promise.resolve('ok')
        },
      }
      return ch
    },
    removeChannel(ch: { topic: string }) {
      removedChannels.push(ch.topic)
      topics.get(ch.topic)?.delete(ch as never)
      return Promise.resolve('ok')
    },
  } as unknown as NonNullable<Parameters<typeof subscribeImpRoom>[0]['realtimeClient']>

  let serverSeq = 5
  let kickedPlayer = false
  let pauseB: (() => void) | null = null
  let resumeB: (() => void) | null = null
  const snapsA: ImpRoomSnapshot[] = []
  const snapsB: ImpRoomSnapshot[] = []
  let lostReasonB = ''

  const fetchFor = (uid: string) => async () => {
    if (uid === 'u-p2' && kickedPlayer) {
      throw new Error('Join room first.')
    }
    return makeImpSnapshot({ eventSeq: serverSeq })
  }

  const ctrlA = subscribeImpRoom({
    roomId: 'imp-room-1',
    userId: 'u-host',
    realtimeClient: fakeClient,
    fetchSnapshot: fetchFor('u-host'),
    tickRoom: fetchFor('u-host'),
    subscribePause: () => () => {},
    subscribeResume: () => () => {},
    onSnapshot: snap => {
      snapsA.push(snap)
    },
  })

  const ctrlB = subscribeImpRoom({
    roomId: 'imp-room-1',
    userId: 'u-p2',
    realtimeClient: fakeClient,
    fetchSnapshot: fetchFor('u-p2'),
    tickRoom: fetchFor('u-p2'),
    subscribePause: cb => {
      pauseB = cb
      return () => {}
    },
    subscribeResume: cb => {
      resumeB = cb
      return () => {}
    },
    onSnapshot: snap => {
      snapsB.push(snap)
    },
    onMembershipLost: reason => {
      lostReasonB = reason
    },
  })

  await new Promise(r => setTimeout(r, 40))
  try {
    assert.equal(snapsA[snapsA.length - 1]?.eventSeq, 5)
    assert.equal(snapsB[snapsB.length - 1]?.eventSeq, 5)

    // Broadcast nudge updates peer after server advances sequence
    serverSeq = 8
    ctrlA.sendSyncPulse(serverSeq)
    await new Promise(r => setTimeout(r, 80))
    assert.equal(snapsB[snapsB.length - 1]?.eventSeq, 8)

    // Background pause + foreground resume pulls latest snapshot
    serverSeq = 11
    pauseB!()
    resumeB!()
    await new Promise(r => setTimeout(r, 40))
    assert.equal(snapsB[snapsB.length - 1]?.eventSeq, 11)

    // Kicked player detects membership removal cleanly
    kickedPlayer = true
    await ctrlB.forceTick()
    assert.equal(lostReasonB, 'Join room first.')
  } finally {
    ctrlA.dispose()
    ctrlB.dispose()
  }
  assert.equal(removedChannels.length, 2)
  assert.equal(topics.get('imp-room:imp-room-1')?.size ?? 0, 0)
})

test('SQL migration 0108_imposter_campus_core.sql enforces secret isolation, CSPRNG, ties, and idempotent XP', () => {
  const sql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/0108_imposter_campus_core.sql'),
    'utf8',
  )

  // Zero client reads on secrets, secret roles, or secret ballots
  assert.match(sql, /revoke all on table[\s\S]*public\.imp_room_secrets[\s\S]*from public, anon, authenticated;/i)
  assert.match(sql, /revoke all on table[\s\S]*public\.imp_secret_roles[\s\S]*from public, anon, authenticated;/i)
  assert.match(sql, /revoke all on table[\s\S]*public\.imp_votes[\s\S]*from public, anon, authenticated;/i)

  // Never uses unqualified gen_random_bytes / extensions
  assert.equal(/extensions\.gen_random_/i.test(sql), false)
  assert.equal(/\bgen_random_bytes\s*\(/i.test(sql), false)
  assert.ok(sql.includes('pg_catalog.gen_random_uuid()'))

  // Safe search_path on SECURITY DEFINER RPCs
  assert.match(sql, /set search_path = ''/i)

  // Secret role check & no secret word returned to Imposter before results
  assert.match(sql, /if v_role\.role = 'imposter' then/i)
  assert.match(sql, /'secretWord', case when v_room\.status = 'results' then v_room\.revealed_word else null end/i)

  // Deterministic tie policy & ban block on kick
  assert.ok(sql.includes("'tie_skip'"))
  assert.ok(sql.includes('v_existing.is_kicked'))
  assert.ok(sql.includes('xp_awarded = true'))
})

test('SQL migration 0109_games_security_hardening.sql closes member enumeration, deadlines, and null-user guards', () => {
  const sql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/0109_games_security_hardening.sql'),
    'utf8',
  )

  // Membership helper RPCs cannot be used to enumerate arbitrary third-party users
  assert.match(sql, /p_user is null or p_user = auth\.uid\(\)/i)
  assert.match(sql, /sk_is_room_member[\s\S]*p_user = auth\.uid\(\)/i)
  assert.match(sql, /imp_is_room_member[\s\S]*p_user = auth\.uid\(\)/i)

  // Strict server deadlines on guesses, clues, and final guesses
  assert.ok(sql.includes('Turn time expired — guesses are closed.'))
  assert.ok(sql.includes('Clue deadline has passed.'))
  assert.ok(sql.includes('Final guess deadline has passed.'))

  // Null-safe three-valued logic guard on host checks
  assert.ok(sql.includes('v_room.host_id is distinct from v_user'))

  // Realtime publication idempotent block
  assert.ok(sql.includes('alter publication supabase_realtime add table'))
})

test('Imposter TSX components use valid CAMPUS Games button classes without undefined games-btn/games-back-btn', () => {
  const dir = path.resolve(process.cwd(), 'src/features/imposter')
  const files = [
    path.join(dir, 'ImposterRoot.tsx'),
    path.join(dir, 'components/ImposterHeader.tsx'),
    path.join(dir, 'components/ImposterAgentArtwork.tsx'),
    path.join(dir, 'components/ImposterRoleCard.tsx'),
    path.join(dir, 'components/ImposterRosterStrip.tsx'),
    path.join(dir, 'components/ImposterVisuals.tsx'),
    path.join(dir, 'components/ImposterLobby.tsx'),
    path.join(dir, 'components/ImposterArena.tsx'),
    path.join(dir, 'components/ImposterResults.tsx'),
  ]
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8')
    assert.equal(/\bgames-btn\b/.test(src), false, `${path.basename(file)} must use games-cta-primary/secondary`)
    assert.equal(/\bgames-back-btn\b/.test(src), false, `${path.basename(file)} must use games-back-pill`)
  }
})

test('Phase 2.9 custom artwork, dense 10-player roster, and all 9 game screens render cleanly with strict secret isolation', async () => {
  const { default: ImposterLobby } = await import('./components/ImposterLobby')
  const { default: ImposterArena } = await import('./components/ImposterArena')
  const { default: ImposterResults } = await import('./components/ImposterResults')
  const tenPlayers: ImpPlayer[] = Array.from({ length: 10 }, (_, idx) => ({
    id: `p-${idx + 1}`,
    userId: `u-agent-${idx + 1}`,
    displayName: idx === 9 ? 'Alexandria-LongName-Agent10' : `Agent ${idx + 1}`,
    username: `agent${idx + 1}`,
    avatarUrl: null,
    seatIndex: idx + 1,
    isHost: idx === 0,
    isReady: true,
    isEliminated: idx === 8,
    revealedRole: idx === 8 ? 'crew' : null,
    hasSubmittedClue: idx < 4,
    hasVoted: idx < 6,
    xpEarned: idx === 2 ? 40 : 15,
    isActive: true,
    connectionState: idx === 7 ? 'away' : 'online',
    lastHeartbeatAt: new Date().toISOString(),
  }))

  const crewSecret: ImpMySecret = {
    matchNo: 2,
    myRole: 'crew',
    secretWord: 'Telescope',
    wordCategory: 'technology',
    teammates: [],
  }
  const impSecret: ImpMySecret = {
    matchNo: 2,
    myRole: 'imposter',
    secretWord: null,
    wordCategory: 'technology',
    teammates: [{ userId: 'u-agent-5', displayName: 'Agent 5' }],
  }

  const baseTen = makeImpSnapshot({
    code: 'OPS9042',
    currentRound: 2,
    players: tenPlayers,
    currentClueUserId: 'u-agent-3',
    wordCategory: 'technology',
    clues: [
      { id: 'c1', roundNo: 2, turnIndex: 0, userId: 'u-agent-1', authorName: 'Agent 1', clueText: 'Glass', createdAt: new Date().toISOString() },
      { id: 'c2', roundNo: 2, turnIndex: 1, userId: 'u-agent-2', authorName: 'Agent 2', clueText: 'Stars', createdAt: new Date().toISOString() },
    ],
  })

  // Lobby renders custom character SVGs and Clearance Vault
  const lobbyTenHtml = renderToStaticMarkup(
    createElement(ImposterLobby, {
      snapshot: { ...baseTen, status: 'lobby' },
      currentUserId: 'u-agent-1',
      onlineUserIds: new Set(['u-agent-1', 'u-agent-2']),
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
  assert.ok(lobbyTenHtml.includes('CLEARANCE CODE'))
  assert.ok(lobbyTenHtml.includes('imp-agent-svg'))
  assert.ok(lobbyTenHtml.includes('10/10'))

  // Clue round renders dense 10-player grid + spotlight speaker + clue sequence
  const clueDenseHtml = renderToStaticMarkup(
    createElement(ImposterArena, {
      snapshot: { ...baseTen, status: 'clue_round' },
      secret: crewSecret,
      currentUserId: 'u-agent-1',
      onlineUserIds: new Set(['u-agent-1', 'u-agent-3']),
      busyAction: null,
      notify: () => {},
      onSubmitClue: async () => {},
      onSendChat: async () => {},
      onSubmitVote: async () => {},
      onSubmitFinalGuess: async () => {},
      onClaimHost: async () => {},
      onLeave: async () => {},
      onForceTick: async () => {},
    }),
  )
  assert.ok(clueDenseHtml.includes('imp-agent-grid dense'))
  assert.ok(clueDenseHtml.includes('TRANSMITTING NOW'))
  assert.ok(clueDenseHtml.includes('TELESCOPE'))

  // Final guess isolates secret word from Imposter while rendering breach UI
  const finalGuessHtml = renderToStaticMarkup(
    createElement(ImposterArena, {
      snapshot: { ...baseTen, status: 'final_guess', finalGuessUserId: 'u-agent-2' },
      secret: impSecret,
      currentUserId: 'u-agent-2',
      onlineUserIds: new Set(['u-agent-1', 'u-agent-2']),
      busyAction: null,
      notify: () => {},
      onSubmitClue: async () => {},
      onSendChat: async () => {},
      onSubmitVote: async () => {},
      onSubmitFinalGuess: async () => {},
      onClaimHost: async () => {},
      onLeave: async () => {},
      onForceTick: async () => {},
    }),
  )
  assert.ok(finalGuessHtml.includes('LAST-GASP BREACH OVERRIDE'))
  assert.ok(finalGuessHtml.includes('Vault Hijack Active'))
  assert.equal(finalGuessHtml.includes('TELESCOPE'), false)

  // Singular round vs plural rounds formatting
  const singleRoundResults = renderToStaticMarkup(
    createElement(ImposterResults, {
      snapshot: makeImpSnapshot({ status: 'results', currentRound: 1, winnerSide: 'imposters', revealedWord: 'Telescope' }),
      currentUserId: 'u-host',
      busyAction: null,
      onRematch: async () => {},
      onExit: () => {},
    }),
  )
  assert.ok(singleRoundResults.includes('1 Round</span>'))
  assert.ok(singleRoundResults.includes('Imposters Win!'))
  assert.ok(singleRoundResults.includes('imp-scene-svg'))
})

test('Phase 3.0 enforces true full-screen shell during matches and ivory card / character art direction', () => {
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8')
  const gamesShellSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/games/GamesShell.tsx'), 'utf8')
  const stylesSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/styles.css'), 'utf8')
  const impRootSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/features/imposter/ImposterRoot.tsx'), 'utf8')
  const impCssSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/features/imposter/imposter.css'), 'utf8')

  // App & GamesShell hide mobile header, sidebars, and bottom nav when gameFullscreen is active
  assert.ok(appSrc.includes("gameFullscreen ? ' game-fullscreen' : ''"))
  assert.ok(appSrc.includes('!gameFullscreen && ('))
  assert.ok(gamesShellSrc.includes('onFullscreenChange={setImpFullscreen}'))
  assert.match(stylesSrc, /\.app-shell\.game-fullscreen[\s\S]*\.mobile-bottom-nav[\s\S]*display:\s*none\s*!important/i)

  // Match fullscreen triggers on start and stays active across phases and rematch until room exit
  assert.ok(impRootSrc.includes("snapshot.status !== 'lobby' || snapshot.matchNo > 1"))
  assert.ok(impRootSrc.includes('syncImpNativeFullscreenChrome(matchFullscreen)'))
  assert.match(impCssSrc, /\.imp-root\.imp-fullscreen-stage[\s\S]*position:\s*fixed;[\s\S]*inset:\s*0;[\s\S]*100dvh/i)
})
