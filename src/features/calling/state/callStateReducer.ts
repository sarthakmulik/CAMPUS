import {
  type CallMediaSnapshot,
  type CallParticipantRecord,
  type CallSessionPhase,
  type CallSessionState,
  type CallSnapshot,
  type CallUiMode,
  type CampusCallRecord,
  createEmptyMediaSnapshot,
  getOrCreateCallingDeviceId,
  isTerminalCallStatus,
} from '../types'

export function createInitialCallState(localDeviceId = getOrCreateCallingDeviceId()): CallSessionState {
  return {
    phase: 'idle',
    uiMode: 'hidden',
    activeCall: null,
    incomingCall: null,
    participants: [],
    conversationTitle: null,
    media: createEmptyMediaSnapshot(),
    errorMessage: null,
    endedSummary: null,
    localDeviceId,
    connectedSinceMs: null,
  }
}

export function derivePhaseFromSnapshot(
  snapshot: CallSnapshot,
  currentUserId: string,
  mediaConnectionState: CallMediaSnapshot['connectionState'],
): CallSessionPhase {
  const { call, participants } = snapshot
  if (isTerminalCallStatus(call.status)) return 'ended'

  const myPart = participants.find((p) => p.user_id === currentUserId)
  if (!myPart || myPart.left_at || ['declined', 'removed', 'left', 'missed', 'cancelled'].includes(myPart.invitation_status)) {
    return 'ended'
  }

  if (myPart.invitation_status === 'invited' || myPart.invitation_status === 'ringing') {
    return 'incoming_ringing'
  }

  if (call.call_type === 'direct' && (call.status === 'initiated' || call.status === 'ringing') && call.initiator_id === currentUserId) {
    return 'outgoing_ringing'
  }

  if (mediaConnectionState === 'reconnecting' || call.status === 'reconnecting') {
    return 'reconnecting'
  }

  if (call.status === 'connected' || mediaConnectionState === 'connected') {
    return 'connected'
  }

  return 'connecting_media'
}

export function formatEndReasonSummary(call: CampusCallRecord): string {
  switch (call.status) {
    case 'declined':
      return 'Call declined'
    case 'cancelled':
      return 'Call cancelled'
    case 'no_answer':
    case 'expired':
      return 'No answer'
    case 'busy':
      return 'Busy on another call'
    case 'unavailable':
      return 'Unavailable for calls'
    case 'failed':
      return 'Call connection failed'
    default:
      return 'Call ended'
  }
}

export function mergeCallSnapshotIntoState(
  prev: CallSessionState,
  snapshot: CallSnapshot,
  currentUserId: string,
): CallSessionState {
  const { call, participants, conversationTitle } = snapshot
  const myPart = participants.find((p) => p.user_id === currentUserId)

  // Handle secondary incoming call while user is not already on a live active call
  const nextPhase = derivePhaseFromSnapshot(snapshot, currentUserId, prev.media.connectionState)

  if (prev.activeCall && prev.activeCall.id !== call.id) {
    // Another call snapshot arrived while user is already engaged in activeCall:
    // ignore incoming updates unless prev.activeCall is already ended/idle
    if (!isTerminalCallStatus(prev.activeCall.status) && prev.phase !== 'idle' && prev.phase !== 'ended') {
      return prev
    }
  }

  // Incoming invitation while idle -> expose incomingCall & incoming_ringing phase
  if (nextPhase === 'incoming_ringing') {
    return {
      ...prev,
      phase: 'incoming_ringing',
      uiMode: prev.uiMode === 'hidden' ? 'fullscreen' : prev.uiMode,
      activeCall: call,
      incomingCall: snapshot,
      participants,
      conversationTitle: conversationTitle ?? prev.conversationTitle,
      errorMessage: null,
      endedSummary: null,
    }
  }

  if (nextPhase === 'ended') {
    return {
      ...prev,
      phase: 'ended',
      uiMode: prev.activeCall ? prev.uiMode : 'hidden',
      activeCall: call,
      incomingCall: prev.incomingCall?.call.id === call.id ? null : prev.incomingCall,
      participants,
      conversationTitle: conversationTitle ?? prev.conversationTitle,
      endedSummary: myPart?.invitation_status === 'removed' ? 'Removed from call' : formatEndReasonSummary(call),
      connectedSinceMs: prev.connectedSinceMs,
    }
  }

  const connectedSinceMs =
    nextPhase === 'connected'
      ? (prev.connectedSinceMs ?? (call.connected_at ? Date.parse(call.connected_at) : Date.now()))
      : prev.connectedSinceMs

  const nextUiMode: CallUiMode = prev.uiMode === 'hidden' ? 'fullscreen' : prev.uiMode

  return {
    ...prev,
    phase: nextPhase,
    uiMode: nextUiMode,
    activeCall: call,
    incomingCall: null,
    participants,
    conversationTitle: conversationTitle ?? prev.conversationTitle,
    errorMessage: null,
    endedSummary: null,
    connectedSinceMs,
  }
}

export function shouldFetchMediaToken(
  snapshot: CallSnapshot,
  currentUserId: string,
  localDeviceId: string,
): boolean {
  const { call, participants } = snapshot
  if (isTerminalCallStatus(call.status)) return false
  const myPart = participants.find((p) => p.user_id === currentUserId)
  if (!myPart || myPart.invitation_status !== 'accepted' || myPart.left_at) return false
  if (myPart.device_id && localDeviceId && myPart.device_id !== localDeviceId) return false
  // Wait for callee acceptance before joining LiveKit room on 1:1 DM?
  // Caller joins immediately after initiating or once accepted/connecting so WebRTC warms cleanly.
  return true
}

export function getRemotePeersFromSnapshot(
  participants: CallParticipantRecord[],
  currentUserId: string,
): CallParticipantRecord[] {
  return participants.filter((p) => p.user_id !== currentUserId)
}
