export type SkRoomVisibility = 'public' | 'friends' | 'private'
export type SkRoomStatus = 'lobby' | 'drawing' | 'round_reveal' | 'finished' | 'expired'
export type SkDifficulty = 'easy' | 'medium' | 'hard' | 'mixed'
export type SkDrawTimeSec = 45 | 60 | 75 | 90 | 120

export type SkPlayer = {
  id: string
  userId: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  seatIndex: number
  isHost: boolean
  isReady: boolean
  score: number
  roundScore: number
  hasGuessed: boolean
  guessRank: number | null
  xpEarned: number
  isActive: boolean
  connectionState: 'online' | 'reconnecting' | 'disconnected' | string
  lastHeartbeatAt: string
}

export type SkGuessEntry = {
  id: string
  roundNo: number
  turnIndex: number
  userId: string | null
  authorName: string
  kind: 'guess' | 'close' | 'correct' | 'system'
  message: string
  pointsAwarded: number
  createdAt: string
}

export type SkRoomSnapshot = {
  id: string
  code: string
  hostId: string
  visibility: SkRoomVisibility
  status: SkRoomStatus
  maxPlayers: number
  roundCount: number
  drawTimeSec: SkDrawTimeSec
  difficulty: SkDifficulty
  currentRound: number
  currentTurnIndex: number
  totalTurns: number
  currentArtistId: string | null
  wordCategory: string | null
  wordLength: number
  maskedHint: string
  revealedWord: string | null
  turnStartedAt: string | null
  turnEndsAt: string | null
  revealEndsAt: string | null
  xpAwarded: boolean
  canClaimHost: boolean
  eventSeq: number
  serverNow: string
  players: SkPlayer[]
  guesses: SkGuessEntry[]
}

export type SkPublicLobbyItem = {
  roomId: string
  hostUserId: string
  hostDisplayName: string
  hostAvatarUrl: string | null
  status: SkRoomStatus
  roundCount: number
  drawTimeSec: number
  difficulty: SkDifficulty
  playerCount: number
  maxPlayers: number
}

export type SkInviteItem = {
  inviteId: string
  roomId: string
  inviterName: string
  inviterAvatarUrl: string | null
  difficulty: SkDifficulty
  roundCount: number
  playerCount: number
  maxPlayers: number
}

export type SkInvitableFriend = {
  userId: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  alreadyInvited: boolean
  inRoom: boolean
}

export type SkLaunchIntent =
  | { kind: 'room_code'; code: string; createdAt: number; attemptId: string }
  | { kind: 'invite'; inviteId: string; createdAt: number; attemptId: string }

export type SkBrushTool = 'pen' | 'eraser'

export type SkStrokePoint = {
  /** Normalized horizontal coordinate [0..1]. */
  x: number
  /** Normalized vertical coordinate [0..1]. */
  y: number
  /** Optional relative pressure multiplier [0.4..1.5]. */
  p?: number
}

export type SkStroke = {
  strokeId: string
  turnIndex: number
  tool: SkBrushTool
  color: string
  width: number
  points: SkStrokePoint[]
}

export type SkDrawBroadcastPacket =
  | {
      type: 'stroke_segment'
      senderId: string
      turnIndex: number
      seq: number
      strokeId: string
      tool: SkBrushTool
      color: string
      width: number
      points: SkStrokePoint[]
    }
  | {
      type: 'undo'
      senderId: string
      turnIndex: number
      seq: number
      strokeId?: string
    }
  | {
      type: 'clear'
      senderId: string
      turnIndex: number
      seq: number
    }
  | {
      type: 'canvas_sync'
      senderId: string
      turnIndex: number
      strokes: SkStroke[]
    }
