/**
 * Domain types for CAMPUS Truth or Dare (Phase 1: Offline Pass & Play core,
 * structured so Phase 3 online multiplayer adapters swap in cleanly).
 */

export type TdMode = 'pass_play' | 'online'

export type TdDifficulty = 'easy' | 'medium' | 'hard'

export type TdChoice = 'truth' | 'dare'

export type TdRoundOutcome = 'completed' | 'skipped'

export type TdCategoryId =
  | 'funny_casual'
  | 'friends_friendship'
  | 'crush_romance'
  | 'college_edition'
  | 'bold_spicy'

export type TdScreen =
  | 'home'
  | 'pass_play_setup'
  | 'category_setup'
  | 'first_spinner_select'
  | 'arena'
  | 'player_reveal'
  | 'challenge'
  | 'round_complete'
  | 'summary'

export type TdCategory = {
  id: TdCategoryId
  title: string
  subtitle: string
  emoji: string
  accent: string
}

export type TdPrompt = {
  id: string
  categoryId: TdCategoryId
  type: TdChoice
  difficulty: TdDifficulty
  text: string
  isCustom?: boolean
  submittedByName?: string
}

export type TdCustomPromptStatus = 'pending' | 'approved' | 'rejected'

export type TdCustomPrompt = {
  id: string
  categoryId: TdCategoryId
  type: TdChoice
  difficulty: TdDifficulty
  text: string
  submittedByPlayerId: string
  submittedByName: string
  status: TdCustomPromptStatus
  createdAt: number
}

export type TdPlayer = {
  id: string
  name: string
  initials: string
  avatarUrl: string | null
  color: string
  isHost: boolean
  truthsDone: number
  daresDone: number
  skipsUsed: number
}

export type TdRoundRecord = {
  roundNo: number
  spinnerId: string
  spinnerName: string
  selectedId: string
  selectedName: string
  choice: TdChoice
  promptId: string
  promptText: string
  categoryId: TdCategoryId
  categoryTitle: string
  difficulty: TdDifficulty
  isCustom: boolean
  outcome: TdRoundOutcome
  completedAt: number
}

export type TdSpinPlan = {
  targetPlayerId: string
  targetSeatIndex: number
  targetAngleDeg: number
  durationMs: number
  startedAt: number
  /** Normalized starting progress [0..1) when joining an in-flight online spin mid-way. */
  initialProgress?: number
}

export type TdGameState = {
  version: 1
  screen: TdScreen
  mode: TdMode
  players: TdPlayer[]
  selectedCategoryIds: TdCategoryId[]
  difficulty: TdDifficulty
  currentSpinnerId: string | null
  lastSelectedPlayerId: string | null
  selectedPlayerId: string | null
  pendingSpin: TdSpinPlan | null
  /** Cumulative clockwise angle (degrees; 0 = top seat). Never wraps negatively. */
  bottleAngleDeg: number
  activeChoice: TdChoice | null
  activePrompt: TdPrompt | null
  lastOutcome: TdRoundOutcome | null
  usedPromptIds: string[]
  customPrompts: TdCustomPrompt[]
  roundHistory: TdRoundRecord[]
  roundNo: number
  startedAt: number | null
  updatedAt: number
}

export const TD_MIN_PLAYERS = 2
export const TD_MAX_PLAYERS = 12
