#!/usr/bin/env node
/**
 * CAMPUS Games — Live Authenticated Security & Multiplayer E2E Harness
 *
 * Executes against the real remote Supabase backend (NO mocks, NO fake accounts).
 *
 * Required environment variables:
 *   CAMPUS_TEST_USERS_JSON='[{"email":"...","password":"..."}, ... 4 accounts ...]'
 *   (or CAMPUS_TEST_USER1_EMAIL / CAMPUS_TEST_USER1_PASSWORD ... USER4)
 *
 * Never prints JWTs, passwords, or service-role secrets.
 */

import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'

function loadDotEnv() {
  const envPath = path.resolve(process.cwd(), '.env')
  if (!fs.existsSync(envPath)) return {}
  const out = {}
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  return out
}

function loadCredentials() {
  if (process.env.CAMPUS_TEST_USERS_JSON) {
    const parsed = JSON.parse(process.env.CAMPUS_TEST_USERS_JSON)
    if (Array.isArray(parsed) && parsed.length >= 4) return parsed.slice(0, 4)
  }
  const list = []
  for (let i = 1; i <= 4; i += 1) {
    const email = process.env[`CAMPUS_TEST_USER${i}_EMAIL`]
    const password = process.env[`CAMPUS_TEST_USER${i}_PASSWORD`]
    if (email && password) list.push({ email, password })
  }
  return list
}

const fileEnv = loadDotEnv()
const SUPABASE_URL = process.env.VITE_SUPABASE_URL || fileEnv.VITE_SUPABASE_URL
const SUPABASE_ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY || fileEnv.VITE_SUPABASE_ANON_KEY

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error('Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY.')
  process.exit(2)
}

const creds = loadCredentials()
if (creds.length < 4) {
  console.error(
    [
      'SKIPPED: Live multi-account suite requires 4 real authenticated accounts.',
      'Set CAMPUS_TEST_USERS_JSON or CAMPUS_TEST_USER1..4_EMAIL / _PASSWORD before running.',
      'No fake accounts or mock transports were substituted.',
    ].join('\n'),
  )
  process.exit(3)
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
let passed = 0
let failed = 0

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function signInClients() {
  const sessions = []
  for (let i = 0; i < creds.length; i += 1) {
    const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { data, error } = await client.auth.signInWithPassword({
      email: creds[i].email,
      password: creds[i].password,
    })
    if (error || !data.user) {
      throw new Error(`Account #${i + 1} sign-in failed: ${error?.message || 'no user'}`)
    }
    sessions.push({ idx: i + 1, userId: data.user.id, client })
  }
  return sessions
}

async function rpc(client, fn, params = {}) {
  const { data, error } = await client.rpc(fn, params)
  if (error) throw new Error(`${fn} RPC error: ${error.message}`)
  return data
}

async function waitForPhase(tickFn, targetStatuses, timeoutMs = 45_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const snap = await tickFn()
    if (targetStatuses.includes(snap.status)) return snap
    await sleep(1100)
  }
  throw new Error(`Timed out waiting for phase ${targetStatuses.join('/')}`)
}

async function main() {
  console.log(`Signing in 4 authenticated accounts against ${SUPABASE_URL}...`)
  const clients = await signInClients()
  const [u1, u2, u3, u4] = clients
  const createdSkRooms = []
  const createdImpRooms = []

  try {
    // -------------------------------------------------------------------------
    // 1. AUTHENTICATED SECURITY BOUNDARY TESTS (verifies Migration 0109)
    // -------------------------------------------------------------------------
    await check('Security: blocks third-party membership enumeration via sk_is_room_member / imp_is_room_member', async () => {
      const skRoom = await rpc(u1.client, 'sk_create_room', {
        p_visibility: 'private',
        p_round_count: 1,
        p_draw_time_sec: 45,
        p_difficulty: 'easy',
      })
      assert.ok(skRoom?.id)
      createdSkRooms.push(skRoom.id)

      const impRoom = await rpc(u1.client, 'imp_create_room', {
        p_visibility: 'private',
        p_mode: 'classic',
        p_imposter_count_setting: 0,
        p_reveal_category: true,
        p_final_guess_enabled: true,
        p_clue_time_sec: 35,
        p_discussion_time_sec: 30,
        p_vote_time_sec: 20,
      })
      assert.ok(impRoom?.id)
      createdImpRooms.push(impRoom.id)

      const { data: enumSk } = await u2.client.rpc('sk_is_room_member', { p_room: skRoom.id, p_user: u1.userId })
      assert.equal(enumSk, false, 'Authenticated non-member must not enumerate Skribbl membership')

      const { data: enumImp } = await u2.client.rpc('imp_is_room_member', { p_room: impRoom.id, p_user: u1.userId })
      assert.equal(enumImp, false, 'Authenticated non-member must not enumerate Imposter membership')
    })

    await check('Security: direct table reads & outsider mutations blocked under authenticated JWT', async () => {
      for (const tbl of ['sk_room_secrets', 'imp_room_secrets', 'imp_secret_roles', 'imp_votes']) {
        const res = await u2.client.from(tbl).select('*').limit(1)
        assert.ok(res.error, `${tbl} must deny direct authenticated SELECT`)
      }
      const outsiderGuess = await rpc(u2.client, 'sk_submit_guess', {
        p_room_id: createdSkRooms[0],
        p_guess: 'hacked',
      })
      assert.ok(outsiderGuess?.error)

      const outsiderClue = await rpc(u2.client, 'imp_submit_clue', {
        p_room_id: createdImpRooms[0],
        p_clue: 'hijack',
      })
      assert.ok(outsiderClue?.error)
    })

    // -------------------------------------------------------------------------
    // 2. SKRIBBL 2-ACCOUNT FULL LIVE MULTIPLAYER E2E
    // -------------------------------------------------------------------------
    await check('Skribbl Live E2E: full 1-round match, Realtime draw, scoring, single XP award, rematch & kick block', async () => {
      const room = await rpc(u1.client, 'sk_create_room', {
        p_visibility: 'private',
        p_round_count: 1,
        p_draw_time_sec: 45,
        p_difficulty: 'easy',
      })
      assert.ok(room?.id && room?.code)
      createdSkRooms.push(room.id)

      const joined = await rpc(u2.client, 'sk_join_room', { p_code: room.code, p_room_id: null })
      assert.equal(joined.id, room.id)

      await rpc(u2.client, 'sk_set_ready', { p_room_id: room.id, p_ready: true })
      let state = await rpc(u1.client, 'sk_start_match', { p_room_id: room.id })
      assert.equal(state.status, 'drawing')
      assert.equal(state.totalTurns, 2)

      // Complete both turns so match reaches 'finished' and awards XP once
      for (let turn = 0; turn < 2; turn += 1) {
        if (state.status !== 'drawing') {
          state = await waitForPhase(() => rpc(u1.client, 'sk_tick_room', { p_room_id: room.id }), ['drawing'], 15_000)
        }
        const artist = state.currentArtistId === u1.userId ? u1 : u2
        const guesser = state.currentArtistId === u1.userId ? u2 : u1

        const artistSecret = await rpc(artist.client, 'sk_get_my_secret_word', { p_room_id: room.id })
        const guesserSecret = await rpc(guesser.client, 'sk_get_my_secret_word', { p_room_id: room.id })
        assert.ok(typeof artistSecret.secretWord === 'string' && artistSecret.secretWord.length > 0)
        assert.equal(guesserSecret.secretWord, null, 'Guesser must never receive secretWord')

        if (turn === 0) {
          let gotStroke = false
          const chA = artist.client.channel(`sk-room:${room.id}`, { config: { broadcast: { self: false } } })
          const chB = guesser.client.channel(`sk-room:${room.id}`, { config: { broadcast: { self: false } } })
          chB.on('broadcast', { event: 'sk_draw' }, () => { gotStroke = true })
          await Promise.all([
            new Promise(res => chA.subscribe(s => s === 'SUBSCRIBED' && res())),
            new Promise(res => chB.subscribe(s => s === 'SUBSCRIBED' && res())),
          ])
          await chA.send({
            type: 'broadcast',
            event: 'sk_draw',
            payload: {
              type: 'stroke_segment',
              senderId: artist.userId,
              turnIndex: state.currentTurnIndex,
              seq: 1,
              strokeId: 'e2e-live-1',
              tool: 'pen',
              color: '#6654f5',
              width: 8,
              points: [{ x: 0.2, y: 0.2 }, { x: 0.7, y: 0.7 }],
            },
          })
          await sleep(450)
          await Promise.all([artist.client.removeChannel(chA), guesser.client.removeChannel(chB)])
          assert.equal(gotStroke, true, 'Guesser must receive artist broadcast stroke')

          const miss = await rpc(guesser.client, 'sk_submit_guess', { p_room_id: room.id, p_guess: 'wrongwordxyz1' })
          assert.equal(miss.outcome, 'miss')
        }

        const hit = await rpc(guesser.client, 'sk_submit_guess', {
          p_room_id: room.id,
          p_guess: artistSecret.secretWord,
        })
        assert.equal(hit.outcome, 'correct')
        assert.ok(hit.pointsAwarded > 0)
        state = hit.snapshot
      }

      const finished = await waitForPhase(() => rpc(u1.client, 'sk_tick_room', { p_room_id: room.id }), ['finished'], 15_000)
      assert.equal(finished.xpAwarded, true)
      const xpSum = finished.players.reduce((acc, p) => acc + (p.xpEarned || 0), 0)
      assert.ok(xpSum > 0, 'XP must be credited once on finished match')

      const rematch = await rpc(u1.client, 'sk_rematch_room', { p_room_id: room.id })
      assert.equal(rematch.status, 'lobby')
      assert.equal(rematch.xpAwarded, false)

      await rpc(u1.client, 'sk_leave_or_kick', { p_room_id: room.id, p_target_user_id: u2.userId })
      const blocked = await rpc(u2.client, 'sk_join_room', { p_code: room.code, p_room_id: null })
      assert.match(blocked?.error || '', /removed/i)
    })

    // -------------------------------------------------------------------------
    // 3. IMPOSTER 4-ACCOUNT FULL LIVE MULTIPLAYER E2E
    // -------------------------------------------------------------------------
    await check('Imposter Live E2E (classic): 4-account roles, secrecy, clues, voting, final guess, XP & rematch', async () => {
      const room = await rpc(u1.client, 'imp_create_room', {
        p_visibility: 'private',
        p_mode: 'classic',
        p_imposter_count_setting: 0,
        p_reveal_category: true,
        p_final_guess_enabled: true,
        p_clue_time_sec: 25,
        p_discussion_time_sec: 30,
        p_vote_time_sec: 20,
      })
      assert.ok(room?.id && room?.code)
      createdImpRooms.push(room.id)

      for (const p of [u2, u3, u4]) {
        const j = await rpc(p.client, 'imp_join_room', { p_code: room.code, p_room_id: null })
        assert.equal(j.id, room.id)
        await rpc(p.client, 'imp_set_ready', { p_room_id: room.id, p_ready: true })
      }

      const started = await rpc(u1.client, 'imp_start_match', { p_room_id: room.id })
      assert.equal(started.status, 'role_reveal')

      const secrets = await Promise.all(
        clients.map(c => rpc(c.client, 'imp_get_my_secret', { p_room_id: room.id }).then(s => ({ ...s, clientObj: c }))),
      )
      const imposters = secrets.filter(s => s.myRole === 'imposter')
      const crew = secrets.filter(s => s.myRole === 'crew')
      assert.equal(imposters.length, 1)
      assert.equal(crew.length, 3)
      assert.equal(imposters[0].secretWord, null, 'Imposter must never receive secretWord')
      const impUser = imposters[0].clientObj
      const crewSecretWord = crew[0].secretWord
      assert.ok(typeof crewSecretWord === 'string' && crewSecretWord.length > 0)

      // Advance past 7s role_reveal into clue_round
      let state = await waitForPhase(() => rpc(u1.client, 'imp_tick_room', { p_room_id: room.id }), ['clue_round'], 15_000)

      // Verify crew literal secret word clue is blocked + out-of-turn blocked
      const activeTurnClient = clients.find(c => c.userId === state.currentClueUserId)
      const offTurnClient = clients.find(c => c.userId !== state.currentClueUserId)
      const offTurnErr = await rpc(offTurnClient.client, 'imp_submit_clue', { p_room_id: room.id, p_clue: 'early' })
      assert.ok(offTurnErr?.error)

      for (let i = 0; i < 4; i += 1) {
        const turnPlayer = clients.find(c => c.userId === state.currentClueUserId)
        assert.ok(turnPlayer)
        if (turnPlayer.userId !== impUser.userId) {
          const literalErr = await rpc(turnPlayer.client, 'imp_submit_clue', {
            p_room_id: room.id,
            p_clue: crewSecretWord,
          })
          assert.ok(literalErr?.error, 'Crew literal secret word clue must be blocked')
        }
        state = await rpc(turnPlayer.client, 'imp_submit_clue', {
          p_room_id: room.id,
          p_clue: `campusclue${i + 1}`,
        })
      }
      assert.equal(state.status, 'discussion')

      const chatRes = await rpc(crew[0].clientObj.client, 'imp_send_chat', {
        p_room_id: room.id,
        p_message: 'Suspecting player vote check',
      })
      assert.equal(chatRes.status, 'discussion')

      // Advance past 30s discussion into voting
      state = await waitForPhase(() => rpc(u1.client, 'imp_tick_room', { p_room_id: room.id }), ['voting'], 42_000)

      // Self-vote must be rejected
      const selfVoteErr = await rpc(crew[0].clientObj.client, 'imp_submit_vote', {
        p_room_id: room.id,
        p_target_user_id: crew[0].clientObj.userId,
      })
      assert.match(selfVoteErr?.error || '', /yourself/i)

      // Cast votes targeting the Imposter (and Imposter votes Crewmate 0)
      for (const c of crew) {
        state = await rpc(c.clientObj.client, 'imp_submit_vote', {
          p_room_id: room.id,
          p_target_user_id: impUser.userId,
        })
      }
      state = await rpc(impUser.client, 'imp_submit_vote', {
        p_room_id: room.id,
        p_target_user_id: crew[0].clientObj.userId,
      })
      assert.equal(state.status, 'vote_reveal')
      assert.equal(state.voteOutcome, 'eliminated')
      assert.equal(state.eliminatedUserId, impUser.userId)

      // Wait for vote_reveal -> final_guess
      state = await waitForPhase(() => rpc(u1.client, 'imp_tick_room', { p_room_id: room.id }), ['final_guess'], 15_000)
      assert.equal(state.finalGuessUserId, impUser.userId)

      // Final guess resolves match to results with single XP award
      const finalState = await rpc(impUser.client, 'imp_submit_final_guess', {
        p_room_id: room.id,
        p_word_guess: 'wrongfinalguessxyz',
      })
      assert.equal(finalState.status, 'results')
      assert.equal(finalState.winnerSide, 'crew')
      assert.equal(finalState.xpAwarded, true)

      const rematch = await rpc(u1.client, 'imp_rematch_room', { p_room_id: room.id })
      assert.equal(rematch.status, 'lobby')
      assert.equal(rematch.xpAwarded, false)
    })

    await check('Imposter Live E2E (campus_chaos): room creation, word isolation & category visibility', async () => {
      const room = await rpc(u1.client, 'imp_create_room', {
        p_visibility: 'private',
        p_mode: 'campus_chaos',
        p_imposter_count_setting: 0,
        p_reveal_category: true,
        p_final_guess_enabled: true,
        p_clue_time_sec: 25,
        p_discussion_time_sec: 30,
        p_vote_time_sec: 20,
      })
      createdImpRooms.push(room.id)
      for (const p of [u2, u3, u4]) {
        await rpc(p.client, 'imp_join_room', { p_code: room.code, p_room_id: null })
        await rpc(p.client, 'imp_set_ready', { p_room_id: room.id, p_ready: true })
      }
      const started = await rpc(u1.client, 'imp_start_match', { p_room_id: room.id })
      assert.equal(started.mode, 'campus_chaos')
      assert.ok(started.wordCategory)

      const secrets = await Promise.all(clients.map(c => rpc(c.client, 'imp_get_my_secret', { p_room_id: room.id })))
      const imp = secrets.find(s => s.myRole === 'imposter')
      assert.ok(imp && imp.secretWord === null && imp.wordCategory === started.wordCategory)
    })
  } finally {
    for (const roomId of createdSkRooms) {
      for (const c of clients) {
        await c.client.rpc('sk_leave_or_kick', { p_room_id: roomId, p_target_user_id: null }).catch(() => {})
      }
    }
    for (const roomId of createdImpRooms) {
      for (const c of clients) {
        await c.client.rpc('imp_leave_or_kick', { p_room_id: roomId, p_target_user_id: null }).catch(() => {})
      }
    }
  }

  console.log(`\nLive verification summary: ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
