import test from 'node:test'
import assert from 'node:assert/strict'
import {
  addPassPlayPlayer,
  advanceToNextSpinner,
  buildSafeCampusShareDraft,
  chooseTruthOrDare,
  completeBottleSpin,
  computeEligiblePlayers,
  createInitialTdState,
  endCurrentGame,
  removePassPlayPlayer,
  replayWithSamePlayers,
  resolveCurrentChallenge,
  reviewCustomPrompt,
  setDifficultyLevel,
  setFirstSpinner,
  startBottleSpin,
  submitCustomPrompt,
  summarizeGameMetrics,
  toggleCategorySelection,
} from './gameMachine'
import {
  computeTargetSpinAngle,
  normalizeAngleDeg,
  seatAngleDeg,
  seatCoordinates,
} from '../utils/bottleGeometry'
import { TD_MAX_PLAYERS, TD_MIN_PLAYERS } from '../types'
import { clearTdSession, healTdState, readSavedTdSession, saveTdSession } from './storage'

function setupPlayers(count: number) {
  let state = createInitialTdState({ name: 'You' })
  for (let i = 2; i <= count; i += 1) {
    state = addPassPlayPlayer(state, `Player ${i}`)
  }
  return state
}

test('Pass & Play player bounds enforce 2-12 limits and protect host + live floor', () => {
  let state = createInitialTdState({ name: 'Arjun' })
  assert.equal(state.players.length, 1)

  // Cannot spin with only 1 player
  const spinAttempt = startBottleSpin(state)
  assert.equal(spinAttempt.pendingSpin, null)

  // Host cannot be removed
  const afterRemoveHost = removePassPlayPlayer(state, 'tdp_host')
  assert.equal(afterRemoveHost.players.length, 1)

  // Fill to max 12 players cleanly
  for (let i = 2; i <= TD_MAX_PLAYERS + 3; i += 1) {
    state = addPassPlayPlayer(state, `Friend ${i}`)
  }
  assert.equal(state.players.length, TD_MAX_PLAYERS)

  // Drop down to 2 and start active arena; cannot drop below TD_MIN_PLAYERS once live
  while (state.players.length > TD_MIN_PLAYERS) {
    state = removePassPlayPlayer(state, state.players[state.players.length - 1].id)
  }
  state = setFirstSpinner(state, state.players[0].id)
  assert.equal(state.screen, 'arena')
  const blockedRemove = removePassPlayPlayer(state, state.players[1].id)
  assert.equal(blockedRemove.players.length, TD_MIN_PLAYERS)
})

test('Bottle geometry aligns clockwise with top=0 deg and accumulates forward rotation', () => {
  const quad = seatCoordinates(4, 40)
  assert.equal(seatAngleDeg(0, 4), 0)
  assert.equal(seatAngleDeg(1, 4), 90)
  assert.equal(seatAngleDeg(2, 4), 180)
  assert.equal(seatAngleDeg(3, 4), 270)
  assert.ok(Math.abs(quad[0].xPct - 50) < 0.01 && quad[0].yPct < 20)
  assert.ok(quad[1].xPct > 80 && Math.abs(quad[1].yPct - 50) < 0.01)

  const targetSeat = 7
  const totalSeats = 12
  const expectedCenter = seatAngleDeg(targetSeat, totalSeats)
  const targetDeg = computeTargetSpinAngle(1240, targetSeat, totalSeats, {
    extraFullSpins: 5,
    rng: () => 0.5,
  })
  assert.ok(targetDeg > 1240 + 5 * 360)
  const modDiff = Math.abs(normalizeAngleDeg(targetDeg) - expectedCenter)
  assert.ok(modDiff < 8, `expected landing within seat sector, diff=${modDiff}`)
})

test('2-player edge case alternates turns cleanly without deadlock', () => {
  let state = setupPlayers(2)
  state = setFirstSpinner(state, state.players[0].id)

  for (let round = 1; round <= 6; round += 1) {
    const prevSpinner = state.currentSpinnerId
    state = startBottleSpin(state, () => 0.5)
    assert.ok(state.pendingSpin)
    state = completeBottleSpin(state)
    assert.notEqual(state.selectedPlayerId, prevSpinner)

    const expectedNextSpinner = state.selectedPlayerId
    state = chooseTruthOrDare(state, round % 2 === 0 ? 'dare' : 'truth')
    state = resolveCurrentChallenge(state, round % 3 === 0 ? 'skipped' : 'completed')
    state = advanceToNextSpinner(state)
    assert.equal(state.currentSpinnerId, expectedNextSpinner)
  }

  assert.equal(state.roundHistory.length, 6)
})

test('3-12 player eligibility blocks self-selection and immediate repeat across 60 rounds', () => {
  for (const playerCount of [3, 6, 12]) {
    let state = setupPlayers(playerCount)
    state = setFirstSpinner(state, state.players[0].id)

    for (let r = 0; r < 60; r += 1) {
      const spinnerBefore = state.currentSpinnerId
      const lastSelectedBefore = state.lastSelectedPlayerId
      const eligible = computeEligiblePlayers(state.players, spinnerBefore, lastSelectedBefore)

      assert.ok(eligible.every(p => p.id !== spinnerBefore))
      if (lastSelectedBefore) {
        assert.ok(eligible.every(p => p.id !== lastSelectedBefore))
      }

      state = startBottleSpin(state, () => ((r * 37) % 100) / 100)
      assert.ok(state.pendingSpin)
      const pickedId = state.pendingSpin.targetPlayerId
      assert.notEqual(pickedId, spinnerBefore)
      if (lastSelectedBefore) {
        assert.notEqual(pickedId, lastSelectedBefore)
      }

      state = completeBottleSpin(state)
      state = chooseTruthOrDare(state, r % 2 === 0 ? 'truth' : 'dare')
      state = resolveCurrentChallenge(state, r % 4 === 0 ? 'skipped' : 'completed')
      state = advanceToNextSpinner(state)

      assert.equal(state.currentSpinnerId, pickedId)
      assert.equal(state.lastSelectedPlayerId, pickedId)
    }
  }
})

test('Challenge history prevents prompt repeats until exhausted and cycles safely', () => {
  let state = setupPlayers(4)
  state = setDifficultyLevel(state, 'easy')
  state = setFirstSpinner(state, state.players[0].id)

  const seenFirstPass = new Set<string>()
  for (let i = 0; i < 8; i += 1) {
    state = startBottleSpin(state, () => 0.3)
    state = completeBottleSpin(state)
    state = chooseTruthOrDare(state, 'truth', () => 0.1)
    assert.ok(state.activePrompt)
    seenFirstPass.add(state.activePrompt.id)
    state = resolveCurrentChallenge(state, 'completed')
    state = advanceToNextSpinner(state)
  }

  // Unique non-repeating prompts were drawn during first pass
  assert.ok(seenFirstPass.size >= 6)

  const summary = summarizeGameMetrics(state)
  assert.equal(summary.totalRounds, 8)
  assert.equal(summary.truths, 8)
  assert.equal(summary.dares, 0)
  assert.equal(summary.completed, 8)
  assert.equal(summary.skipped, 0)
})

test('Custom questions require Host approval when submitted by players and reset cleanly on replay', () => {
  let state = setupPlayers(3)
  state = setDifficultyLevel(state, 'medium')
  // Narrow category to bold_spicy so approved custom prompt stands out cleanly
  state = toggleCategorySelection(state, 'bold_spicy')
  state = toggleCategorySelection(state, 'funny_casual')
  state = toggleCategorySelection(state, 'friends_friendship')

  // Short invalid prompt rejected
  const invalidRes = submitCustomPrompt(state, {
    categoryId: 'bold_spicy',
    type: 'dare',
    difficulty: 'medium',
    text: 'hi',
    submittedByPlayerId: state.players[1].id,
  })
  assert.ok(invalidRes.error)

  // Valid player prompt enters as pending (NOT active yet)
  const pendingRes = submitCustomPrompt(state, {
    categoryId: 'bold_spicy',
    type: 'dare',
    difficulty: 'medium',
    text: 'Invent a 10-second victory handshake with every player at the table!',
    submittedByPlayerId: state.players[1].id,
  })
  assert.equal(pendingRes.error, null)
  state = pendingRes.state
  assert.equal(state.customPrompts[0].status, 'pending')

  // Before approval, choosing Dare never draws pending custom prompt
  state = setFirstSpinner(state, state.players[0].id)
  state = startBottleSpin(state, () => 0.2)
  state = completeBottleSpin(state)
  state = chooseTruthOrDare(state, 'dare', () => 0.0)
  assert.notEqual(state.activePrompt?.id, state.customPrompts[0].id)
  state = resolveCurrentChallenge(state, 'skipped')
  state = advanceToNextSpinner(state)

  // Host approves prompt -> prioritized into active deck!
  state = reviewCustomPrompt(state, state.customPrompts[0].id, 'approved')
  assert.equal(state.customPrompts[0].status, 'approved')

  state = startBottleSpin(state, () => 0.5)
  state = completeBottleSpin(state)
  state = chooseTruthOrDare(state, 'dare', () => 0.0)
  assert.equal(state.activePrompt?.id, state.customPrompts[0].id)
  assert.equal(state.activePrompt?.isCustom, true)

  state = resolveCurrentChallenge(state, 'completed')
  state = endCurrentGame(state)
  assert.equal(state.screen, 'summary')
  const metrics = summarizeGameMetrics(state)
  assert.equal(metrics.totalRounds, 2)
  assert.equal(metrics.skipped, 1)
  assert.equal(metrics.completed, 1)

  // Play Again resets stats/rounds while keeping seated players & approved custom prompts
  const replayed = replayWithSamePlayers(state)
  assert.equal(replayed.screen, 'category_setup')
  assert.equal(replayed.players.length, 3)
  assert.equal(replayed.roundHistory.length, 0)
  assert.equal(replayed.customPrompts.length, 1)
  assert.ok(replayed.players.every(p => p.truthsDone === 0 && p.daresDone === 0 && p.skipsUsed === 0))
})

test('Saved session healing recovers stale screens and Pause-to-Home preserves saved arena', () => {
  const brokenChallenge = {
    ...setupPlayers(3),
    screen: 'challenge' as const,
    selectedPlayerId: null,
    activePrompt: null,
  }
  const healed = healTdState(brokenChallenge)
  assert.equal(healed.screen, 'arena')
  assert.ok(healed.currentSpinnerId)

  // Mock localStorage to verify Save -> Return to Home does not erase paused match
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
    const active = setFirstSpinner(setupPlayers(4), 'tdp_host')
    saveTdSession(active)
    // Simulates switching screen back to 'home' via Pause
    saveTdSession({ ...active, screen: 'home' })
    const restored = readSavedTdSession()
    assert.ok(restored)
    assert.equal(restored.screen, 'arena')
    assert.equal(restored.players.length, 4)

    clearTdSession()
    assert.equal(readSavedTdSession(), null)
  } finally {
    ;(globalThis as { window?: unknown }).window = prevWindow
  }
})

test('Safe CAMPUS share draft includes aggregate totals and omits private prompt texts', () => {
  let state = setupPlayers(4)
  const secretPrompt = 'Secret private crush confession test marker xyz123'
  const res = submitCustomPrompt(state, {
    categoryId: 'crush_romance',
    type: 'truth',
    difficulty: 'hard',
    text: secretPrompt,
    submittedByPlayerId: state.players[0].id,
    autoApproveForHost: true,
  })
  assert.equal(res.error, null)
  state = setDifficultyLevel(res.state, 'hard')
  state = toggleCategorySelection(state, 'crush_romance')
  state = setFirstSpinner(state, state.players[0].id)
  state = startBottleSpin(state, () => 0.4)
  state = completeBottleSpin(state)
  state = chooseTruthOrDare(state, 'truth', () => 0)
  state = {
    ...state,
    activePrompt: state.activePrompt ? { ...state.activePrompt, text: secretPrompt } : null,
  }
  state = resolveCurrentChallenge(state, 'completed')
  state = endCurrentGame(state)

  const draft = buildSafeCampusShareDraft(state)
  assert.ok(draft.includes('4-player Truth or Dare'))
  assert.ok(draft.includes('1 rounds'))
  assert.ok(draft.includes('1 Truths'))
  assert.equal(draft.includes(secretPrompt), false)
})
