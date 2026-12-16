export type ImpRoomVisibility = 'public' | 'friends' | 'private'
export type ImpGameMode = 'classic' | 'campus_chaos' | 'quick_match'
export type ImpRole = 'crew' | 'imposter'
export type ImpRoomStatus =
  | 'lobby'
  | 'role_reveal'
  | 'clue_round'
  | 'discussion'
  | 'voting'
  | 'vote_reveal'
  | 'final_guess'
  | 'results'
  | 'expired'

export type ImpClueTimeSec = 25 | 35 | 45
export type ImpDiscussionTimeSec = 30 | 45 | 60 | 90
export type ImpVoteTimeSec = 20 | 30 | 45

export type ImpPlayer = {
  id: string
  userId: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  seatIndex: number
  isHost: boolean
  isReady: boolean
  isEliminated: boolean
  revealedRole: ImpRole | null
  hasSubmittedClue: boolean
  hasVoted: boolean
  xpEarned: number
  isActive: boolean
  connectionState: 'online' | 'reconnecting' | 'disconnected' | string
  lastHeartbeatAt: string
}

export type ImpClueEntry = {
  id: string
  roundNo: number
  turnIndex: number
  userId: string
  authorName: string
  clueText: string
  createdAt: string
}

export type ImpMessageEntry = {
  id: string
  roundNo: number
  userId: string | null
  authorName: string
  kind: 'chat' | 'system'
  message: string
  createdAt: string
}

export type ImpVoteTallyRow = {
  targetUserId: string
  targetName: string
  votes: number
}

export type ImpRoomSnapshot = {
  id: string
  code: string
  hostId: string
  visibility: ImpRoomVisibility
  mode: ImpGameMode
  status: ImpRoomStatus
  minPlayers: number
  maxPlayers: number
  imposterCountSetting: number
  effectiveImposters: number
  revealCategory: boolean
  finalGuessEnabled: boolean
  clueTimeSec: ImpClueTimeSec
  discussionTimeSec: ImpDiscussionTimeSec
  voteTimeSec: ImpVoteTimeSec
  currentRound: number
  currentClueIndex: number
  currentClueUserId: string | null
  wordCategory: string | null
  eliminatedUserId: string | null
  eliminatedRole: ImpRole | null
  voteOutcome: 'eliminated' | 'tie_skip' | 'no_votes' | null
  voteTally: ImpVoteTallyRow[]
  finalGuessUserId: string | null
  finalGuessText: string | null
  revealedWord: string | null
  winnerSide: 'crew' | 'imposters' | 'aborted' | null
  winReason: string | null
  phaseStartedAt: string | null
  phaseEndsAt: string | null
  xpAwarded: boolean
  canClaimHost: boolean
  matchNo: number
  eventSeq: number
  serverNow: string
  players: ImpPlayer[]
  clues: ImpClueEntry[]
  messages: ImpMessageEntry[]
}

export type ImpMySecret = {
  matchNo?: number
  myRole: ImpRole | null
  secretWord: string | null
  wordCategory: string | null
  teammates: Array<{ userId: string; displayName: string }>
}

export type ImpPublicLobbyItem = {
  roomId: string
  hostUserId: string
  hostDisplayName: string
  hostAvatarUrl: string | null
  mode: ImpGameMode
  playerCount: number
  maxPlayers: number
}

export type ImpInviteItem = {
  inviteId: string
  roomId: string
  inviterName: string
  inviterAvatarUrl: string | null
  mode: ImpGameMode
  playerCount: number
  maxPlayers: number
}

export type ImpInvitableFriend = {
  userId: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  alreadyInvited: boolean
  inRoom: boolean
}

export type ImpLaunchIntent =
  | { kind: 'room_code'; code: string; createdAt: number; attemptId: string }
  | { kind: 'invite'; inviteId: string; createdAt: number; attemptId: string }
