/**
 * Core TypeScript definitions for the CAMPUS GAMES platform and the expandable
 * multi-game registry (starting with Real-World GPS Manhunt).
 */

export type GameStatus = 'live' | 'beta' | 'coming_soon'
export type GameCategory = 'real_world_gps' | 'campus_social' | 'strategy' | 'party'
export type GameLeaderboardScope = 'friends' | 'campus' | 'global' | 'seasonal'

export type GameCatalogEntry = {
  key: string
  title: string
  tagline: string
  description: string
  category: GameCategory
  minPlayers: number
  maxPlayers: number
  supportsGps: boolean
  supports3d: boolean
  status: GameStatus
  config: Record<string, unknown>
}

export type GameArena = {
  id: string
  campusId: string | null
  name: string
  locality: string
  city: string
  centerLat: number
  centerLng: number
  defaultRadiusM: number
  safetyNotes: string
  isPreset: boolean
}

export type GamePlayerStats = {
  gamesPlayed: number
  gamesWon: number
  hunterWins: number
  runnerWins: number
  totalCaptures: number
  totalEscapes: number
  objectivesCompleted: number
  totalSurvivalSec: number
  xp: number
  level: number
  seasonXp: number
}

export type GameAchievementItem = {
  key: string
  title: string
  description: string
  xpReward: number
  icon: string
  earnedAt: string | null
}

export type GameRoomPreview = {
  id: string
  code: string
  name: string
  gameKey: string
  modeKey: string
  visibility: 'private' | 'friends' | 'public'
  playerCount: number
  maxPlayers: number
  arenaName: string
  hostName: string
  status: 'lobby' | 'starting' | 'in_progress'
}

export type FriendPlayingItem = {
  userId: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  roomId: string
  roomCode: string
  gameTitle: string
  status: 'lobby' | 'in_progress'
}

export type RecentMatchItem = {
  matchId: string
  gameKey: string
  modeKey: string
  arenaName: string
  role: 'hunter' | 'runner'
  won: boolean
  xpEarned: number
  endedAt: string
}

export type GameRoomVisibility = 'private' | 'friends' | 'public'
export type GameLocationMode = 'tactical_clues' | 'live_turns'
export type GameZoneShrinkSpeed = 'slow' | 'normal' | 'fast' | 'none'
export type GameRoomModeKey = 'classic' | 'infection' | 'bounty_hunter'

export type GameRoomMember = {
  userId: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  collegeShortName: string | null
  isHost: boolean
  isReady: boolean
  safetyAccepted: boolean
  connectionState: 'online' | 'reconnecting' | 'disconnected' | string
  joinedAt: string
}

export type GameRoomDetail = {
  id: string
  code: string
  name: string
  gameKey: string
  modeKey: GameRoomModeKey
  visibility: GameRoomVisibility
  hostId: string
  arenaId: string | null
  arenaName: string
  customAreaName: string | null
  centerLat: number
  centerLng: number
  radiusM: number
  maxPlayers: number
  durationMin: number
  hunterCount: number
  headStartSec: number
  zoneShrinkSpeed: GameZoneShrinkSpeed
  abilitiesEnabled: boolean
  locationMode: GameLocationMode
  status: 'lobby' | 'starting' | 'in_progress' | 'ended' | 'cancelled'
  activeMatchId?: string | null
  playerCount: number
  readyCount: number
  createdAt: string
  members: GameRoomMember[]
}

export type GameRoomInviteItem = {
  inviteId: string
  roomId: string
  roomCode: string
  roomName: string
  inviterId: string
  inviterName: string
  inviterAvatarUrl: string | null
  arenaName: string
  createdAt: string
}

export type GameInvitableFriend = {
  id: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  collegeShortName: string | null
  alreadyInvited: boolean
  inRoom: boolean
}

export type CreateRoomInput = {
  name?: string
  gameKey?: string
  modeKey?: GameRoomModeKey
  visibility?: GameRoomVisibility
  arenaId?: string | null
  customAreaName?: string | null
  centerLat?: number
  centerLng?: number
  radiusM?: number
  maxPlayers?: number
  durationMin?: number
  hunterCount?: number
  headStartSec?: number
  zoneShrinkSpeed?: GameZoneShrinkSpeed
  abilitiesEnabled?: boolean
  locationMode?: GameLocationMode
}

export type UpdateRoomPatch = Partial<{
  name: string
  modeKey: GameRoomModeKey
  visibility: GameRoomVisibility
  arenaId: string | null
  customAreaName: string | null
  centerLat: number
  centerLng: number
  radiusM: number
  maxPlayers: number
  durationMin: number
  hunterCount: number
  headStartSec: number
  zoneShrinkSpeed: GameZoneShrinkSpeed
  abilitiesEnabled: boolean
  locationMode: GameLocationMode
}>

export type GamesHomeSummary = {
  error?: string
  stats: GamePlayerStats
  catalog: GameCatalogEntry[]
  arenas: GameArena[]
  achievements: GameAchievementItem[]
  friendsCount: number
  currentRoom?: GameRoomDetail | null
  activeRooms: GameRoomPreview[]
  friendsPlaying: FriendPlayingItem[]
  myInvites?: GameRoomInviteItem[]
  recentMatches: RecentMatchItem[]
}

export type GamesLeaderboardEntry = {
  userId: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  collegeShortName: string | null
  xp: number
  seasonXp: number
  level: number
  gamesPlayed: number
  gamesWon: number
  totalCaptures: number
  totalEscapes: number
  rankPosition: number
}

export type GameMatchPhase = 'head_start' | 'active' | 'final_hunt' | 'ended' | 'cancelled'

export type GameHunterAbilityKey =
  | 'radar_pulse'
  | 'footprint_scanner'
  | 'area_scan'
  | 'bounty_target'

export type GameRunnerAbilityKey =
  | 'ghost_mode'
  | 'decoy_signal'
  | 'smoke_screen'
  | 'emergency_escape'

export type GameAbilityKey = GameHunterAbilityKey | GameRunnerAbilityKey

export type GameMatchPlayer = {
  userId: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  role: 'hunter' | 'runner'
  status: 'active' | 'captured' | 'left' | 'eliminated'
  capturesCount: number
  objectivesCount: number
  xpEarned: number
  isBounty: boolean
  ghostActive: boolean
  revealed: boolean
  insideSafeZone: boolean
  hasPosition: boolean
  lat: number | null
  lng: number | null
  headingDeg: number | null
  speedMps?: number | null
  accuracyM: number | null
  source?: string | null
  quality?: string | null
  altitudeM?: number | null
  satellitesUsed?: number | null
  isEstimated?: boolean
  positionUpdatedAt: string | null
}

export type GameMatchObjective = {
  id: string
  title: string
  kind: 'supply_drop' | 'extraction_beacon' | 'intel_node'
  lat: number
  lng: number
  radiusM: number
  xpReward: number
  status: 'active' | 'completed'
  completedBy: string | null
}

export type GameCluePing = {
  id: string
  kind: 'radar' | 'footprint' | 'area_scan' | 'decoy' | 'bounty'
  label: string
  lat: number
  lng: number
  radiusM: number
  expiresAt: string
}

export type GameMatchEvent = {
  id: string
  eventType: string
  actorId: string | null
  payload: Record<string, unknown>
  createdAt: string
}

export type GameMatchState = {
  id: string
  roomId: string
  gameKey: string
  modeKey: GameRoomModeKey
  arenaName: string
  centerLat: number
  centerLng: number
  initialRadiusM: number
  currentSafeRadiusM: number
  zoneShrinkSpeed: GameZoneShrinkSpeed
  locationMode: GameLocationMode
  abilitiesEnabled: boolean
  captureRadiusM: number
  phase: GameMatchPhase
  winnerSide: 'hunters' | 'runners' | 'cancelled' | null
  endReason: string | null
  smokeActive: boolean
  startedAt: string
  huntStartsAt: string
  endsAt: string
  endedAt: string | null
  serverNow: string
  myRole: 'hunter' | 'runner'
  myStatus: 'active' | 'captured' | 'left' | 'eliminated'
  myGhostUntil: string | null
  players: GameMatchPlayer[]
  objectives: GameMatchObjective[]
  clues: GameCluePing[]
  events: GameMatchEvent[]
}
