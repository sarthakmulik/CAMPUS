/**
 * TypeScript contracts and pure synchronization utilities for Truth or Dare
 * Online Multiplayer (`0097_truth_or_dare_core.sql`).
 */
import type { TdCategoryId, TdChoice, TdCustomPromptStatus, TdDifficulty } from '../types'

export type TdRoomVisibility = 'private' | 'friends'
export type TdRoomStatus = 'lobby' | 'setup' | 'playing' | 'completed' | 'cancelled'
export type TdRoundPhase = 'idle' | 'spinning' | 'active_challenge' | 'round_complete'
export type TdRoundOutcomeOnline =
  | 'pending'
  | 'completed'
  | 'skipped'
  | 'timeout_skipped'
  | 'cancelled'
export type TdReportType = 'custom_prompt' | 'player_behavior' | 'room_behavior'

export type TdOnlinePlayer = {
  userId: string
  seatIndex: number
  displayName: string
  username: string | null
  avatarUrl: string | null
  isHost: boolean
  isReady: boolean
  isConnected: boolean
  lastHeartbeatAt: string
  truthsDone: number
  daresDone: number
  skipsUsed: number
  joinedAt: string
}

export type TdOnlineRound = {
  id: string
  roundNo: number
  spinnerUserId: string
  selectedUserId: string
  targetAngleDeg: number
  chosenType: TdChoice | null
  promptId: string | null
  customPromptId: string | null
  promptText: string | null
  categoryId: TdCategoryId | null
  difficulty: TdDifficulty | null
  outcome: TdRoundOutcomeOnline
  startedAt: string
  completedAt: string | null
}

export type TdOnlineCustomPrompt = {
  id: string
  categoryId: TdCategoryId
  type: TdChoice
  difficulty: TdDifficulty
  text: string
  status: TdCustomPromptStatus
  authorId: string
  submittedByName: string
  createdAt: string
}

export type TdOnlineRoundHistoryItem = {
  roundNo: number
  spinnerUserId: string
  selectedUserId: string
  selectedName: string
  chosenType: TdChoice | null
  promptText: string | null
  categoryId: TdCategoryId | null
  difficulty: TdDifficulty | null
  isCustom: boolean
  outcome: TdRoundOutcomeOnline
  completedAt: string | null
}

export type TdRoomSnapshot = {
  id: string
  code: string
  hostId: string
  visibility: TdRoomVisibility
  status: TdRoomStatus
  difficulty: TdDifficulty
  selectedCategoryIds: TdCategoryId[]
  allowCustomPrompts: boolean
  maxPlayers: number
  turnTimeoutSec: number
  currentSpinnerId: string | null
  lastSelectedPlayerId: string | null
  selectedPlayerId: string | null
  bottleAngleDeg: number
  spinStartedAt: string | null
  spinDurationMs: number
  phaseDeadlineAt: string | null
  currentRoundNo: number
  roundPhase: TdRoundPhase
  eventSeq: number
  canClaimHost: boolean
  turnTimeoutElapsed: boolean
  serverNow: string
  expiresAt: string
  players: TdOnlinePlayer[]
  currentRound: TdOnlineRound | null
  customPrompts: TdOnlineCustomPrompt[]
  roundHistory: TdOnlineRoundHistoryItem[]
}

export type TdFriendLobbyCard = {
  roomId: string
  hostUserId: string
  hostDisplayName: string
  hostAvatarUrl: string | null
  playerCount: number
  maxPlayers: number
  difficulty: TdDifficulty
  allowCustomPrompts: boolean
  createdAt: string
}

export type TdInviteCard = {
  inviteId: string
  roomId: string
  inviterId: string
  inviterDisplayName: string
  inviterAvatarUrl: string | null
  playerCount: number
  maxPlayers: number
  difficulty: TdDifficulty
  expiresAt: string
  createdAt: string
}

export type TdInvitePreview = {
  inviteId: string
  roomId: string
  status: 'pending' | 'accepted' | 'declined' | 'expired' | 'revoked'
  inviterId: string
  inviterDisplayName: string
  inviterAvatarUrl: string | null
  playerCount: number
  maxPlayers: number
  difficulty: TdDifficulty
  canJoin: boolean
  unavailableReason: string | null
  isSender?: boolean
}

export type TdInvitableFriend = {
  userId: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  alreadyInvited: boolean
  isMutual: boolean
}

export type TdLaunchIntent =
  | { kind: 'room_code'; code: string; attemptId: string; savedAt: number }
  | { kind: 'invite'; inviteId: string; attemptId: string; savedAt: number }

/** Monotonic snapshot guard: discards delayed out-of-order HTTP responses. */
export function shouldAcceptSnapshot(
  currentEventSeq: number | null,
  incoming: Pick<TdRoomSnapshot, 'eventSeq'>,
): boolean {
  if (currentEventSeq === null) return true
  return incoming.eventSeq >= currentEventSeq
}

/** Estimate `serverTimeMs - clientLocalNowMs` to normalize timer & spin UI across skew. */
export function computeClockOffsetMs(serverNowIso: string | null | undefined, clientNowMs = Date.now()): number {
  if (!serverNowIso) return 0
  const parsed = Date.parse(serverNowIso)
  if (!Number.isFinite(parsed)) return 0
  return parsed - clientNowMs
}

/** Compute remaining authoritative bottle spin ms adjusted for client clock skew. */
export function computeRemainingSpinMs(
  spinStartedAtIso: string | null,
  spinDurationMs: number,
  clockOffsetMs: number,
  clientNowMs = Date.now(),
): number {
  if (!spinStartedAtIso) return 0
  const startedMs = Date.parse(spinStartedAtIso)
  if (!Number.isFinite(startedMs)) return 0
  const estimatedServerNow = clientNowMs + clockOffsetMs
  return Math.max(0, startedMs + spinDurationMs - estimatedServerNow)
}

/** Compute remaining turn timeout ms before Host skip failsafe unlocks. */
export function computeRemainingDeadlineMs(
  deadlineIso: string | null,
  clockOffsetMs: number,
  clientNowMs = Date.now(),
): number {
  if (!deadlineIso) return 0
  const targetMs = Date.parse(deadlineIso)
  if (!Number.isFinite(targetMs)) return 0
  return Math.max(0, targetMs - (clientNowMs + clockOffsetMs))
}
