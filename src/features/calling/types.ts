export type CampusCallType = 'direct' | 'group'

export type CampusCallStatus =
  | 'initiated'
  | 'ringing'
  | 'accepted'
  | 'connecting_media'
  | 'connected'
  | 'reconnecting'
  | 'ended'
  | 'declined'
  | 'cancelled'
  | 'no_answer'
  | 'busy'
  | 'failed'
  | 'expired'
  | 'unavailable'

export type CallParticipantRole = 'caller' | 'callee' | 'host' | 'moderator' | 'member'

export type CallParticipantInvitationStatus =
  | 'invited'
  | 'ringing'
  | 'accepted'
  | 'declined'
  | 'missed'
  | 'cancelled'
  | 'left'
  | 'removed'
  | 'busy'

export type CallMediaStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'failed'

export type CallUiMode = 'hidden' | 'fullscreen' | 'minimized'

export type CampusCallPolicy = {
  allow_member_start?: boolean
  allow_member_join?: boolean
  allow_member_invite?: boolean
  host_can_remove?: boolean
}

export type CampusCallRecord = {
  id: string
  conversation_id: string
  call_type: CampusCallType
  initiator_id: string
  room_name: string
  status: CampusCallStatus
  state_version: number
  max_participants: number
  policy: CampusCallPolicy
  created_at: string
  ringing_started_at: string | null
  accepted_at: string | null
  connected_at: string | null
  ended_at: string | null
  expires_at: string
  ended_by: string | null
  end_reason: string | null
  metadata: Record<string, unknown>
}

export type CallProfileSummary = {
  id: string
  username: string | null
  full_name: string | null
  avatar_url: string | null
}

export type CallParticipantRecord = {
  id: string
  call_id: string
  user_id: string
  device_id: string | null
  participant_identity: string
  participant_role: CallParticipantRole
  invitation_status: CallParticipantInvitationStatus
  media_connection_status: CallMediaStatus
  joined_at: string | null
  left_at: string | null
  is_muted: boolean
  is_camera_enabled: boolean
  last_seen_at: string | null
  created_at: string
  updated_at: string
  profile?: CallProfileSummary | null
}

export type CallSnapshot = {
  call: CampusCallRecord
  participants: CallParticipantRecord[]
  conversationTitle?: string | null
}

export type LiveKitTokenPayload = {
  token: string
  url: string
  room_name: string
  participant_identity: string
  expires_at: number
  expires_in: number
  call_type: CampusCallType
}

export type CallRemoteMediaParticipant = {
  identity: string
  userId: string | null
  name: string
  isSpeaking: boolean
  connectionQuality: 'unknown' | 'poor' | 'good' | 'excellent'
  isMicEnabled: boolean
  isCameraEnabled: boolean
  videoTrack: unknown | null
  audioTrack: unknown | null
}

export type CallMediaSnapshot = {
  connectionState: 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
  localAudioEnabled: boolean
  localVideoEnabled: boolean
  facingMode: 'user' | 'environment'
  localVideoTrack: unknown | null
  localQuality: 'unknown' | 'poor' | 'good' | 'excellent'
  activeSpeakerIdentities: string[]
  remoteParticipants: CallRemoteMediaParticipant[]
  needsAudioUnlock: boolean
  audioError: string | null
  videoError: string | null
}

export type CallSessionPhase =
  | 'idle'
  | 'starting'
  | 'outgoing_ringing'
  | 'incoming_ringing'
  | 'connecting_media'
  | 'connected'
  | 'reconnecting'
  | 'ended'

export type CallSessionState = {
  phase: CallSessionPhase
  uiMode: CallUiMode
  activeCall: CampusCallRecord | null
  incomingCall: CallSnapshot | null
  participants: CallParticipantRecord[]
  conversationTitle: string | null
  media: CallMediaSnapshot
  errorMessage: string | null
  endedSummary: string | null
  localDeviceId: string
  connectedSinceMs: number | null
}

const TERMINAL_CALL_STATUSES = new Set<CampusCallStatus>([
  'ended',
  'declined',
  'cancelled',
  'no_answer',
  'busy',
  'failed',
  'expired',
  'unavailable',
])

export function isTerminalCallStatus(status: string | null | undefined): boolean {
  return Boolean(status && TERMINAL_CALL_STATUSES.has(status as CampusCallStatus))
}

export function createEmptyMediaSnapshot(): CallMediaSnapshot {
  return {
    connectionState: 'disconnected',
    localAudioEnabled: true,
    localVideoEnabled: true,
    facingMode: 'user',
    localVideoTrack: null,
    localQuality: 'unknown',
    activeSpeakerIdentities: [],
    remoteParticipants: [],
    needsAudioUnlock: false,
    audioError: null,
    videoError: null,
  }
}

const DEVICE_ID_STORAGE_KEY = 'campus_calling_device_id_v1'
let memoryFallbackDeviceId: string | null = null

/**
 * Generates and caches a stable per-install device identifier so multi-device
 * ringing cancellation (`accepted_elsewhere`) and single-device answer locking
 * remain consistent across tabs and app restarts without fingerprinting PII.
 */
export function getOrCreateCallingDeviceId(): string {
  if (typeof window !== 'undefined') {
    try {
      const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY)?.trim()
      if (existing) return existing
      const created = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `cmp_dev_${crypto.randomUUID()}`
        : `cmp_dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
      window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, created)
      return created
    } catch {
      // Fallback if localStorage is blocked in a restricted WebView context
    }
  }
  if (!memoryFallbackDeviceId) {
    memoryFallbackDeviceId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `cmp_dev_${crypto.randomUUID()}`
      : `cmp_dev_${Date.now().toString(36)}`
  }
  return memoryFallbackDeviceId
}
