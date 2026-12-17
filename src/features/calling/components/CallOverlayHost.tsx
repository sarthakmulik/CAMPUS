import { useOverlayBackGuard } from '../../../lib/navHistory'
import type { CallContextValue } from '../CallContext'
import ActiveCallView from './ActiveCallView'
import IncomingCallView from './IncomingCallView'
import { RemoteAudioRenderer } from './LiveKitMediaTile'
import MinimizedCallDock from './MinimizedCallDock'

export default function CallOverlayHost({
  callCtx,
  myUserId,
  myName,
  myAvatarUrl,
}: {
  callCtx: CallContextValue
  myUserId: string
  myName: string
  myAvatarUrl?: string | null
}) {
  const { state, acceptIncomingCall, declineIncomingCall, minimizeCall } = callCtx
  const hasCall = Boolean(state.activeCall) && state.phase !== 'idle'
  const isFullscreen = hasCall && state.uiMode === 'fullscreen'

  // Pressing Android hardware Back during fullscreen call minimizes into the floating dock
  useOverlayBackGuard(isFullscreen, minimizeCall)

  if (!hasCall) return null

  return (
    <>
      {isFullscreen ? (
        state.phase === 'incoming_ringing' && state.incomingCall ? (
          <IncomingCallView
            snapshot={state.incomingCall}
            onAcceptVideo={() => void acceptIncomingCall(state.incomingCall?.call.id, { cameraEnabled: true })}
            onAcceptAudio={() => void acceptIncomingCall(state.incomingCall?.call.id, { cameraEnabled: false })}
            onDecline={() => void declineIncomingCall(state.incomingCall?.call.id)}
            onMinimize={minimizeCall}
          />
        ) : (
          <ActiveCallView
            callCtx={callCtx}
            myUserId={myUserId}
            myName={myName}
            myAvatarUrl={myAvatarUrl}
          />
        )
      ) : (
        <>
          {/* Keep remote participant audio attached when minimized across tabs */}
          {state.media.remoteParticipants.map((rp) =>
            rp.audioTrack ? <RemoteAudioRenderer key={rp.identity} track={rp.audioTrack} /> : null,
          )}
          <MinimizedCallDock callCtx={callCtx} myUserId={myUserId} />
        </>
      )}
    </>
  )
}
