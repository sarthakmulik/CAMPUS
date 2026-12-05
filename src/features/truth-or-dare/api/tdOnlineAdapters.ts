/**
 * Pure adapter helpers converting authoritative `TdRoomSnapshot` payloads
 * into existing UI component props (`TdPlayer`, `TdPrompt`, `TdCustomPrompt`, `TdGameState`)
 * without altering offline Pass & Play types.
 */
import { TD_CATEGORY_MAP } from '../data/defaultPrompts'
import type {
  TdCustomPrompt,
  TdGameState,
  TdPlayer,
  TdPrompt,
  TdRoundRecord,
} from '../types'
import type {
  TdOnlineCustomPrompt,
  TdOnlinePlayer,
  TdOnlineRound,
  TdRoomSnapshot,
} from './tdOnlineTypes'

const ONLINE_PALETTE = ['#f59e0b', '#ec4899', '#8b5cf6', '#10b981', '#38bdf8', '#fb7185']

function buildInitials(name: string): string {
  const parts = name.trim().split(/\s+/)
  if (parts.length > 1) {
    return `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`.toUpperCase()
  }
  return name.trim().slice(0, 2).toUpperCase() || '?'
}

export function onlinePlayersToTdPlayers(players: TdOnlinePlayer[]): TdPlayer[] {
  return [...players]
    .sort((a, b) => a.seatIndex - b.seatIndex)
    .map(p => ({
      id: p.userId,
      name: p.displayName,
      initials: buildInitials(p.displayName),
      avatarUrl: p.avatarUrl,
      color: ONLINE_PALETTE[p.seatIndex % ONLINE_PALETTE.length],
      isHost: p.isHost,
      truthsDone: p.truthsDone,
      daresDone: p.daresDone,
      skipsUsed: p.skipsUsed,
    }))
}

export function onlineCustomPromptsToTd(prompts: TdOnlineCustomPrompt[]): TdCustomPrompt[] {
  return prompts.map(p => ({
    id: p.id,
    categoryId: p.categoryId,
    type: p.type,
    difficulty: p.difficulty,
    text: p.text,
    submittedByPlayerId: p.authorId,
    submittedByName: p.submittedByName,
    status: p.status,
    createdAt: Date.parse(p.createdAt) || Date.now(),
  }))
}

export function onlineRoundToActivePrompt(
  round: TdOnlineRound | null,
  customPrompts: TdOnlineCustomPrompt[],
): TdPrompt | null {
  if (!round || !round.chosenType || !round.promptText) return null
  const customAuthor = round.customPromptId
    ? customPrompts.find(c => c.id === round.customPromptId)?.submittedByName
    : undefined
  return {
    id: round.customPromptId ?? round.promptId ?? `online_${round.roundNo}`,
    categoryId: round.categoryId ?? 'funny_casual',
    type: round.chosenType,
    difficulty: round.difficulty ?? 'medium',
    text: round.promptText,
    isCustom: Boolean(round.customPromptId),
    submittedByName: customAuthor,
  }
}

export function computeDisconnectedPlayerIds(
  players: TdOnlinePlayer[],
  presenceOnlineIds: Set<string>,
  serverNowIso: string,
): Set<string> {
  const serverNowMs = Date.parse(serverNowIso) || Date.now()
  const disconnected = new Set<string>()
  for (const p of players) {
    const inPresence = presenceOnlineIds.size > 0 && presenceOnlineIds.has(p.userId)
    const heartbeatAgeMs = serverNowMs - (Date.parse(p.lastHeartbeatAt) || 0)
    const heartbeatFresh = heartbeatAgeMs <= 45_000
    if (!inPresence && (!p.isConnected || !heartbeatFresh)) {
      disconnected.add(p.userId)
    }
  }
  return disconnected
}

export function onlineSnapshotToSummaryState(snapshot: TdRoomSnapshot): TdGameState {
  const players = onlinePlayersToTdPlayers(snapshot.players)
  const nameById = new Map(players.map(p => [p.id, p.name]))
  const history: TdRoundRecord[] = snapshot.roundHistory.map(rec => ({
    roundNo: rec.roundNo,
    spinnerId: rec.spinnerUserId,
    spinnerName: nameById.get(rec.spinnerUserId) ?? 'Spinner',
    selectedId: rec.selectedUserId,
    selectedName: rec.selectedName,
    choice: rec.chosenType ?? 'truth',
    promptId: `online_r${rec.roundNo}`,
    promptText: rec.promptText ?? (rec.outcome === 'timeout_skipped' ? 'Turn skipped after timeout' : ''),
    categoryId: rec.categoryId ?? 'funny_casual',
    categoryTitle: TD_CATEGORY_MAP[rec.categoryId ?? 'funny_casual']?.title ?? 'Classic',
    difficulty: rec.difficulty ?? snapshot.difficulty,
    isCustom: rec.isCustom,
    outcome: rec.outcome === 'completed' ? 'completed' : 'skipped',
    completedAt: Date.parse(rec.completedAt ?? '') || Date.now(),
  }))

  return {
    version: 1,
    screen: 'summary',
    mode: 'online',
    players,
    selectedCategoryIds: snapshot.selectedCategoryIds,
    difficulty: snapshot.difficulty,
    currentSpinnerId: snapshot.currentSpinnerId,
    lastSelectedPlayerId: snapshot.lastSelectedPlayerId,
    selectedPlayerId: snapshot.selectedPlayerId,
    bottleAngleDeg: snapshot.bottleAngleDeg,
    pendingSpin: null,
    activeChoice: null,
    activePrompt: null,
    lastOutcome: null,
    roundNo: snapshot.currentRoundNo,
    usedPromptIds: [],
    customPrompts: onlineCustomPromptsToTd(snapshot.customPrompts),
    roundHistory: history,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  }
}
