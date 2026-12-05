/**
 * Pure, deterministic state machine for CAMPUS Truth or Dare (Pass & Play).
 * Enforces:
 * - 2-12 player bounds
 * - Eligible player isolation (never selects current spinner; excludes last
 *   selected player when 3+ players are seated)
 * - Selected player automatically becomes the next spinner after round completion/skip
 * - Host-approved custom questions prioritized cleanly alongside built-in deck
 * - Non-repeating prompt selection with graceful pool reset
 */
import { DEFAULT_TD_PROMPTS, TD_CATEGORIES, TD_CATEGORY_MAP } from '../data/defaultPrompts'
import { computeTargetSpinAngle } from '../utils/bottleGeometry'
import {
  TD_MAX_PLAYERS,
  TD_MIN_PLAYERS,
  type TdCategoryId,
  type TdChoice,
  type TdCustomPrompt,
  type TdDifficulty,
  type TdGameState,
  type TdPlayer,
  type TdPrompt,
  type TdRoundOutcome,
  type TdRoundRecord,
} from '../types'

const PLAYER_COLORS = [
  '#f59e0b',
  '#ec4899',
  '#8b5cf6',
  '#10b981',
  '#38bdf8',
  '#fb7185',
  '#a78bfa',
  '#34d399',
  '#fbbf24',
  '#f472b6',
  '#60a5fa',
  '#fb923c',
]

export function deriveInitials(name: string): string {
  const clean = name.trim().replace(/\s+/g, ' ')
  if (!clean) return '?'
  const parts = clean.split(' ')
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase()
}

export function createPlayer(
  name: string,
  seatIndex: number,
  options?: { id?: string; avatarUrl?: string | null; isHost?: boolean },
): TdPlayer {
  const cleanName = name.trim().slice(0, 24) || `Player ${seatIndex + 1}`
  return {
    id: options?.id ?? `tdp_${seatIndex + 1}_${Math.random().toString(36).slice(2, 8)}`,
    name: cleanName,
    initials: deriveInitials(cleanName),
    avatarUrl: options?.avatarUrl ?? null,
    color: PLAYER_COLORS[seatIndex % PLAYER_COLORS.length],
    isHost: Boolean(options?.isHost),
    truthsDone: 0,
    daresDone: 0,
    skipsUsed: 0,
  }
}

export function createInitialTdState(host?: {
  name?: string | null
  avatarUrl?: string | null
} | null): TdGameState {
  const hostName = host?.name?.trim() ? host.name.trim() : 'You'
  const firstPlayer = createPlayer(hostName, 0, {
    id: 'tdp_host',
    avatarUrl: host?.avatarUrl ?? null,
    isHost: true,
  })
  return {
    version: 1,
    screen: 'home',
    mode: 'pass_play',
    players: [firstPlayer],
    selectedCategoryIds: ['funny_casual', 'friends_friendship'],
    difficulty: 'medium',
    currentSpinnerId: firstPlayer.id,
    lastSelectedPlayerId: null,
    selectedPlayerId: null,
    pendingSpin: null,
    bottleAngleDeg: 0,
    activeChoice: null,
    activePrompt: null,
    lastOutcome: null,
    usedPromptIds: [],
    customPrompts: [],
    roundHistory: [],
    roundNo: 1,
    startedAt: null,
    updatedAt: Date.now(),
  }
}

/** Reassign deterministic seat colors cleanly after additions/removals. */
function reindexPlayerColors(players: TdPlayer[]): TdPlayer[] {
  return players.map((p, idx) => ({
    ...p,
    color: PLAYER_COLORS[idx % PLAYER_COLORS.length],
  }))
}

export function addPassPlayPlayer(
  state: TdGameState,
  name: string,
  options?: { id?: string; avatarUrl?: string | null },
): TdGameState {
  if (state.players.length >= TD_MAX_PLAYERS) return state
  const trimmed = name.trim().replace(/\s+/g, ' ').slice(0, 24)
  if (!trimmed) return state
  const player = createPlayer(trimmed, state.players.length, options)
  const nextPlayers = reindexPlayerColors([...state.players, player])
  return {
    ...state,
    players: nextPlayers,
    currentSpinnerId: state.currentSpinnerId ?? nextPlayers[0]?.id ?? null,
    updatedAt: Date.now(),
  }
}

export function removePassPlayPlayer(state: TdGameState, playerId: string): TdGameState {
  const target = state.players.find(p => p.id === playerId)
  if (!target || target.isHost) return state
  // Protect active games from dropping below 2 seated players
  const minAllowed = state.screen === 'pass_play_setup' || state.screen === 'home' ? 1 : TD_MIN_PLAYERS
  if (state.players.length <= minAllowed) return state
  const nextPlayers = reindexPlayerColors(state.players.filter(p => p.id !== playerId))
  const nextSpinner =
    state.currentSpinnerId === playerId ? nextPlayers[0]?.id ?? null : state.currentSpinnerId
  const nextLast = state.lastSelectedPlayerId === playerId ? null : state.lastSelectedPlayerId
  return {
    ...state,
    players: nextPlayers,
    currentSpinnerId: nextSpinner,
    lastSelectedPlayerId: nextLast,
    updatedAt: Date.now(),
  }
}

export function renamePassPlayPlayer(state: TdGameState, playerId: string, nextName: string): TdGameState {
  const trimmed = nextName.trim().replace(/\s+/g, ' ').slice(0, 24)
  if (!trimmed) return state
  return {
    ...state,
    players: state.players.map(p =>
      p.id === playerId ? { ...p, name: trimmed, initials: deriveInitials(trimmed) } : p,
    ),
    updatedAt: Date.now(),
  }
}

export function toggleCategorySelection(state: TdGameState, categoryId: TdCategoryId): TdGameState {
  const exists = state.selectedCategoryIds.includes(categoryId)
  let next: TdCategoryId[]
  if (exists) {
    // Always keep at least one active category selected
    if (state.selectedCategoryIds.length <= 1) return state
    next = state.selectedCategoryIds.filter(id => id !== categoryId)
  } else {
    next = [...state.selectedCategoryIds, categoryId]
  }
  return { ...state, selectedCategoryIds: next, updatedAt: Date.now() }
}

export function setDifficultyLevel(state: TdGameState, difficulty: TdDifficulty): TdGameState {
  return { ...state, difficulty, updatedAt: Date.now() }
}

export function setFirstSpinner(
  state: TdGameState,
  spinnerId: string | 'random',
  rng: () => number = Math.random,
): TdGameState {
  if (state.players.length < TD_MIN_PLAYERS) return state
  let chosen = state.players.find(p => p.id === spinnerId) ?? null
  if (!chosen || spinnerId === 'random') {
    const idx = Math.floor(rng() * state.players.length)
    chosen = state.players[Math.max(0, Math.min(state.players.length - 1, idx))]
  }
  return {
    ...state,
    currentSpinnerId: chosen.id,
    lastSelectedPlayerId: null,
    selectedPlayerId: null,
    pendingSpin: null,
    activeChoice: null,
    activePrompt: null,
    startedAt: state.startedAt ?? Date.now(),
    screen: 'arena',
    updatedAt: Date.now(),
  }
}

/**
 * Pure eligibility rule:
 * - Current spinner is NEVER eligible.
 * - With 3+ players, the previous selected player is NEVER eligible on the very next spin.
 * - With 2 players, excluding only currentSpinnerId alternates turns cleanly without deadlock.
 */
export function computeEligiblePlayers(
  players: TdPlayer[],
  currentSpinnerId: string | null,
  lastSelectedPlayerId: string | null,
): TdPlayer[] {
  if (players.length < TD_MIN_PLAYERS) return []
  const withoutSpinner = players.filter(p => p.id !== currentSpinnerId)
  if (players.length >= 3 && lastSelectedPlayerId) {
    const strict = withoutSpinner.filter(p => p.id !== lastSelectedPlayerId)
    if (strict.length > 0) return strict
  }
  return withoutSpinner
}

export function startBottleSpin(state: TdGameState, rng: () => number = Math.random): TdGameState {
  if (state.pendingSpin) return state
  if (state.players.length < TD_MIN_PLAYERS) return state
  const spinnerId = state.currentSpinnerId ?? state.players[0].id
  const eligible = computeEligiblePlayers(state.players, spinnerId, state.lastSelectedPlayerId)
  if (eligible.length === 0) return state

  const pickIdx = Math.floor(rng() * eligible.length)
  const target = eligible[Math.max(0, Math.min(eligible.length - 1, pickIdx))]
  const seatIndex = state.players.findIndex(p => p.id === target.id)
  if (seatIndex < 0) return state

  const targetAngleDeg = computeTargetSpinAngle(
    state.bottleAngleDeg,
    seatIndex,
    state.players.length,
    { rng },
  )
  const durationMs = 3400 + Math.floor(rng() * 750)

  return {
    ...state,
    currentSpinnerId: spinnerId,
    selectedPlayerId: null,
    activeChoice: null,
    activePrompt: null,
    lastOutcome: null,
    pendingSpin: {
      targetPlayerId: target.id,
      targetSeatIndex: seatIndex,
      targetAngleDeg,
      durationMs,
      startedAt: Date.now(),
    },
    screen: 'arena',
    updatedAt: Date.now(),
  }
}

export function completeBottleSpin(state: TdGameState): TdGameState {
  if (!state.pendingSpin) return state
  return {
    ...state,
    bottleAngleDeg: state.pendingSpin.targetAngleDeg,
    selectedPlayerId: state.pendingSpin.targetPlayerId,
    pendingSpin: null,
    screen: 'player_reveal',
    updatedAt: Date.now(),
  }
}

function toPromptList(state: TdGameState): TdPrompt[] {
  const approvedCustom: TdPrompt[] = state.customPrompts
    .filter(c => c.status === 'approved')
    .map(c => ({
      id: c.id,
      categoryId: c.categoryId,
      type: c.type,
      difficulty: c.difficulty,
      text: c.text,
      isCustom: true,
      submittedByName: c.submittedByName,
    }))
  return [...approvedCustom, ...DEFAULT_TD_PROMPTS]
}

export function pickChallengePrompt(
  state: TdGameState,
  choice: TdChoice,
  rng: () => number = Math.random,
): { prompt: TdPrompt; recycledPool: boolean } {
  const all = toPromptList(state)
  const cats = new Set<TdCategoryId>(
    state.selectedCategoryIds.length > 0
      ? state.selectedCategoryIds
      : TD_CATEGORIES.map(c => c.id),
  )
  const used = new Set(state.usedPromptIds)

  const pickRandom = (list: TdPrompt[]): TdPrompt => {
    const idx = Math.floor(rng() * list.length)
    return list[Math.max(0, Math.min(list.length - 1, idx))]
  }

  // Prefer approved unused custom questions first within selected categories & choice
  const exactUnusedCustom = all.filter(
    p => p.isCustom && p.type === choice && cats.has(p.categoryId) && !used.has(p.id),
  )
  if (exactUnusedCustom.length > 0) {
    return { prompt: pickRandom(exactUnusedCustom), recycledPool: false }
  }

  // Tier 1: exact categories + choice + selected difficulty + unused
  const exactUnused = all.filter(
    p => p.type === choice && cats.has(p.categoryId) && p.difficulty === state.difficulty && !used.has(p.id),
  )
  if (exactUnused.length > 0) return { prompt: pickRandom(exactUnused), recycledPool: false }

  // Tier 2: selected categories + choice + any difficulty + unused
  const categoryUnused = all.filter(
    p => p.type === choice && cats.has(p.categoryId) && !used.has(p.id),
  )
  if (categoryUnused.length > 0) return { prompt: pickRandom(categoryUnused), recycledPool: false }

  // Tier 3: any category + choice + unused
  const anyUnused = all.filter(p => p.type === choice && !used.has(p.id))
  if (anyUnused.length > 0) return { prompt: pickRandom(anyUnused), recycledPool: false }

  // Pool exhausted: cycle cleanly from matching exact category pool (or all of type)
  const fallbackPool = all.filter(
    p => p.type === choice && cats.has(p.categoryId) && p.difficulty === state.difficulty,
  )
  const finalPool =
    fallbackPool.length > 0
      ? fallbackPool
      : all.filter(p => p.type === choice && cats.has(p.categoryId))
  return {
    prompt: pickRandom(finalPool.length > 0 ? finalPool : all.filter(p => p.type === choice)),
    recycledPool: true,
  }
}

export function chooseTruthOrDare(
  state: TdGameState,
  choice: TdChoice,
  rng: () => number = Math.random,
): TdGameState {
  if (!state.selectedPlayerId) return state
  const { prompt, recycledPool } = pickChallengePrompt(state, choice, rng)
  const nextUsed = recycledPool
    ? [prompt.id]
    : state.usedPromptIds.includes(prompt.id)
      ? state.usedPromptIds
      : [...state.usedPromptIds, prompt.id]

  return {
    ...state,
    activeChoice: choice,
    activePrompt: prompt,
    usedPromptIds: nextUsed,
    screen: 'challenge',
    updatedAt: Date.now(),
  }
}

export function resolveCurrentChallenge(state: TdGameState, outcome: TdRoundOutcome): TdGameState {
  if (!state.selectedPlayerId || !state.activeChoice || !state.activePrompt) return state
  const spinner =
    state.players.find(p => p.id === state.currentSpinnerId) ?? state.players[0] ?? null
  const selected = state.players.find(p => p.id === state.selectedPlayerId) ?? null
  if (!spinner || !selected) return state

  const catMeta = TD_CATEGORY_MAP[state.activePrompt.categoryId]
  const record: TdRoundRecord = {
    roundNo: state.roundNo,
    spinnerId: spinner.id,
    spinnerName: spinner.name,
    selectedId: selected.id,
    selectedName: selected.name,
    choice: state.activeChoice,
    promptId: state.activePrompt.id,
    promptText: state.activePrompt.text,
    categoryId: state.activePrompt.categoryId,
    categoryTitle: catMeta?.title ?? 'Classic',
    difficulty: state.activePrompt.difficulty,
    isCustom: Boolean(state.activePrompt.isCustom),
    outcome,
    completedAt: Date.now(),
  }

  const nextPlayers = state.players.map(p => {
    if (p.id !== selected.id) return p
    if (outcome === 'skipped') {
      return { ...p, skipsUsed: p.skipsUsed + 1 }
    }
    return state.activeChoice === 'truth'
      ? { ...p, truthsDone: p.truthsDone + 1 }
      : { ...p, daresDone: p.daresDone + 1 }
  })

  return {
    ...state,
    players: nextPlayers,
    lastOutcome: outcome,
    roundHistory: [record, ...state.roundHistory],
    screen: 'round_complete',
    updatedAt: Date.now(),
  }
}

/**
 * Transitions from Round Complete to the next Arena spin:
 * Selected player ALWAYS becomes the new spinner, and is recorded as
 * lastSelectedPlayerId so they cannot be picked again on the very next spin.
 */
export function advanceToNextSpinner(state: TdGameState): TdGameState {
  if (!state.selectedPlayerId) return state
  const nextSpinnerExists = state.players.some(p => p.id === state.selectedPlayerId)
  const nextSpinnerId = nextSpinnerExists
    ? state.selectedPlayerId
    : state.players[0]?.id ?? null

  return {
    ...state,
    currentSpinnerId: nextSpinnerId,
    lastSelectedPlayerId: state.selectedPlayerId,
    selectedPlayerId: null,
    activeChoice: null,
    activePrompt: null,
    lastOutcome: null,
    roundNo: state.roundNo + 1,
    screen: 'arena',
    updatedAt: Date.now(),
  }
}

export function submitCustomPrompt(
  state: TdGameState,
  input: {
    categoryId: TdCategoryId
    type: TdChoice
    difficulty: TdDifficulty
    text: string
    submittedByPlayerId: string
    autoApproveForHost?: boolean
  },
): { state: TdGameState; error: string | null } {
  const cleanText = input.text.trim().replace(/\s+/g, ' ').slice(0, 220)
  if (cleanText.length < 6) {
    return { state, error: 'Question must be at least 6 characters long.' }
  }
  const author =
    state.players.find(p => p.id === input.submittedByPlayerId) ?? state.players[0]
  const entry: TdCustomPrompt = {
    id: `custom_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    categoryId: input.categoryId,
    type: input.type,
    difficulty: input.difficulty,
    text: cleanText,
    submittedByPlayerId: author?.id ?? 'tdp_host',
    submittedByName: author?.name ?? 'Host',
    status: input.autoApproveForHost && author?.isHost ? 'approved' : 'pending',
    createdAt: Date.now(),
  }
  return {
    state: {
      ...state,
      customPrompts: [entry, ...state.customPrompts],
      updatedAt: Date.now(),
    },
    error: null,
  }
}

export function reviewCustomPrompt(
  state: TdGameState,
  promptId: string,
  decision: 'approved' | 'rejected',
): TdGameState {
  return {
    ...state,
    customPrompts: state.customPrompts.map(item =>
      item.id === promptId ? { ...item, status: decision } : item,
    ),
    updatedAt: Date.now(),
  }
}

export function endCurrentGame(state: TdGameState): TdGameState {
  return {
    ...state,
    pendingSpin: null,
    screen: 'summary',
    updatedAt: Date.now(),
  }
}

export function replayWithSamePlayers(state: TdGameState): TdGameState {
  const resetPlayers = state.players.map(p => ({
    ...p,
    truthsDone: 0,
    daresDone: 0,
    skipsUsed: 0,
  }))
  return {
    ...state,
    players: resetPlayers,
    currentSpinnerId: resetPlayers[0]?.id ?? null,
    lastSelectedPlayerId: null,
    selectedPlayerId: null,
    pendingSpin: null,
    activeChoice: null,
    activePrompt: null,
    lastOutcome: null,
    usedPromptIds: [],
    roundHistory: [],
    roundNo: 1,
    startedAt: null,
    screen: 'category_setup',
    updatedAt: Date.now(),
  }
}

export function summarizeGameMetrics(state: TdGameState): {
  totalRounds: number
  truths: number
  dares: number
  skipped: number
  completed: number
} {
  let truths = 0
  let dares = 0
  let skipped = 0
  let completed = 0
  for (const r of state.roundHistory) {
    if (r.choice === 'truth') truths += 1
    if (r.choice === 'dare') dares += 1
    if (r.outcome === 'skipped') skipped += 1
    else completed += 1
  }
  return {
    totalRounds: state.roundHistory.length,
    truths,
    dares,
    skipped,
    completed,
  }
}

/**
 * Generates an aggregate, privacy-safe post draft for optional sharing to CAMPUS.
 * Strictly omits private Truth prompts, Dare texts, custom questions, and answers.
 */
export function buildSafeCampusShareDraft(state: TdGameState): string {
  const metrics = summarizeGameMetrics(state)
  const diffLabel = state.difficulty.charAt(0).toUpperCase() + state.difficulty.slice(1)
  const ranked = [...state.players].sort(
    (a, b) => b.truthsDone + b.daresDone - (a.truthsDone + a.daresDone),
  )
  const mvp = ranked[0]
  const mvpScore = mvp ? mvp.truthsDone + mvp.daresDone : 0

  const lines = [
    `Just wrapped a ${state.players.length}-player Truth or Dare session on CAMPUS!`,
    `Mode: ${diffLabel} · ${metrics.totalRounds} rounds (${metrics.truths} Truths, ${metrics.dares} Dares, ${metrics.skipped} skipped)`,
  ]
  if (mvp && mvpScore > 0) {
    lines.push(`MVP: ${mvp.name} (${mvpScore} completed)`)
  }
  lines.push('#CAMPUSTruthOrDare')
  return lines.join('\n')
}
