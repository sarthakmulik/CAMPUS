import { useEffect, useMemo, useState } from 'react'
import {
  ChevronDown,
  Mic,
  MicOff,
  PhoneOff,
  RefreshCw,
  ShieldAlert,
  UserMinus,
  Users,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import AvatarImage from '../../../components/AvatarImage'
import { initialsFor } from '../../../lib/db'
import type { CallContextValue } from '../CallContext'
import { LiveKitMediaTile } from './LiveKitMediaTile'

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const hrs = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export default function ActiveCallView({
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
  const {
    state,
    audioRoute,
    canSwitchAudioRoute,
    isInPip,
    hangupCall,
    endCallForEveryone,
    removeParticipant,
    toggleMute,
    toggleCamera,
    flipCamera,
    cycleAudioRoute,
    unlockAudio,
    minimizeCall,
  } = callCtx

  const [nowTick, setNowTick] = useState(() => Date.now())
  const [rosterOpen, setRosterOpen] = useState(false)
  const [swappedLocalMain, setSwappedLocalMain] = useState(false)

  useEffect(() => {
    if (state.phase !== 'connected' || !state.connectedSinceMs) return
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [state.connectedSinceMs, state.phase])

  const call = state.activeCall
  const isGroup = call?.call_type === 'group'
  const myPart = state.participants.find((p) => p.user_id === myUserId)
  const canModerate = myPart?.participant_role === 'host' || myPart?.participant_role === 'moderator'

  const peerParticipants = useMemo(
    () => state.participants.filter((p) => p.user_id !== myUserId),
    [myUserId, state.participants],
  )

  const peerDisplayName = useMemo(() => {
    if (isGroup) return state.conversationTitle || 'Group Video Call'
    const p = peerParticipants[0]?.profile
    return p?.full_name || p?.username || 'Campus Student'
  }, [isGroup, peerParticipants, state.conversationTitle])

  const statusText = useMemo(() => {
    if (state.phase === 'starting') return 'Starting call…'
    if (state.phase === 'outgoing_ringing') {
      return call?.status === 'ringing' ? 'Ringing…' : 'Calling…'
    }
    if (state.phase === 'connecting_media') return 'Connecting video…'
    if (state.phase === 'reconnecting') return 'Reconnecting…'
    if (state.phase === 'connected' && state.connectedSinceMs) {
      return formatElapsed(nowTick - state.connectedSinceMs)
    }
    if (state.phase === 'ended') return state.endedSummary || 'Call ended'
    return 'Connecting…'
  }, [call?.status, nowTick, state.connectedSinceMs, state.endedSummary, state.phase])

  const remoteMediaList = state.media.remoteParticipants
  const primaryRemote = remoteMediaList[0] ?? null

  if (isInPip) {
    return (
      <div className="campus-call-pip-stage" aria-label="Picture in picture call">
        <LiveKitMediaTile
          name={primaryRemote?.name || peerDisplayName}
          avatarUrl={peerParticipants[0]?.profile?.avatar_url}
          initials={initialsFor(primaryRemote?.name || peerDisplayName)}
          videoTrack={primaryRemote?.videoTrack ?? null}
          audioTrack={primaryRemote?.audioTrack ?? null}
          muted={primaryRemote ? !primaryRemote.isMicEnabled : false}
          cameraOff={primaryRemote ? !primaryRemote.isCameraEnabled : true}
          isSpeaking={primaryRemote?.isSpeaking ?? false}
          quality={primaryRemote?.connectionQuality}
        />
      </div>
    )
  }
  const remoteSnapshotMatch = primaryRemote
    ? peerParticipants.find((p) => p.participant_identity === primaryRemote.identity || p.user_id === primaryRemote.userId)
    : peerParticipants[0]

  const isLocalSpeaking = myPart
    ? state.media.activeSpeakerIdentities.includes(myPart.participant_identity)
    : false

  const groupGridCount = 1 + remoteMediaList.length
  const gridClass =
    groupGridCount <= 2
      ? 'campus-call-grid is-two'
      : groupGridCount <= 4
        ? 'campus-call-grid is-four'
        : 'campus-call-grid is-six'

  return (
    <div className="campus-call-stage" role="dialog" aria-modal="true" aria-label={`Active call with ${peerDisplayName}`}>
      {/* Header Bar */}
      <div className="campus-call-top-bar">
        <button
          type="button"
          className="campus-call-top-icon"
          aria-label="Minimize call"
          onClick={minimizeCall}
        >
          <ChevronDown size={22} />
        </button>

        <div className="campus-call-top-title">
          <b>{peerDisplayName}</b>
          <span className={state.phase === 'reconnecting' ? 'is-warn' : ''}>{statusText}</span>
        </div>

        <button
          type="button"
          className="campus-call-top-icon"
          aria-label="Call participants"
          onClick={() => setRosterOpen((v) => !v)}
        >
          <Users size={19} />
          {isGroup && <i className="campus-call-count-badge">{state.participants.filter((p) => !p.left_at && p.invitation_status === 'accepted').length}</i>}
        </button>
      </div>

      {/* Warning / Unlock Banners */}
      <div className="campus-call-banners">
        {state.media.needsAudioUnlock && (
          <button type="button" className="campus-call-unlock-banner" onClick={() => void unlockAudio()}>
            <Volume2 size={16} />
            <span>Tap to enable call audio</span>
          </button>
        )}
        {(state.errorMessage || state.media.videoError || state.media.audioError) && (
          <div className="campus-call-warn-banner" role="status">
            <ShieldAlert size={15} />
            <span>{state.errorMessage || state.media.videoError || state.media.audioError}</span>
          </div>
        )}
      </div>

      {/* Video / Stage Viewport */}
      <div className="campus-call-viewport">
        {!isGroup ? (
          <div className="campus-call-dm-layout">
            {swappedLocalMain ? (
              <LiveKitMediaTile
                name={myName}
                avatarUrl={myAvatarUrl}
                initials={initialsFor(myName)}
                videoTrack={state.media.localVideoTrack}
                muted={!state.media.localAudioEnabled}
                cameraOff={!state.media.localVideoEnabled}
                isSpeaking={isLocalSpeaking}
                mirror={state.media.facingMode === 'user'}
                className="campus-call-main-tile"
                subtitle={statusText}
              />
            ) : (
              <LiveKitMediaTile
                name={primaryRemote?.name || peerDisplayName}
                avatarUrl={remoteSnapshotMatch?.profile?.avatar_url}
                initials={initialsFor(primaryRemote?.name || peerDisplayName)}
                videoTrack={primaryRemote?.videoTrack ?? null}
                audioTrack={primaryRemote?.audioTrack ?? null}
                muted={primaryRemote ? !primaryRemote.isMicEnabled : false}
                cameraOff={primaryRemote ? !primaryRemote.isCameraEnabled : true}
                isSpeaking={primaryRemote?.isSpeaking ?? false}
                quality={primaryRemote?.connectionQuality}
                className="campus-call-main-tile"
                subtitle={primaryRemote ? (primaryRemote.isCameraEnabled ? null : 'Camera off') : statusText}
              />
            )}

            {/* Self-view or swapped peer PiP */}
            <div className="campus-call-pip-slot">
              {swappedLocalMain ? (
                <LiveKitMediaTile
                  name={primaryRemote?.name || peerDisplayName}
                  avatarUrl={remoteSnapshotMatch?.profile?.avatar_url}
                  initials={initialsFor(primaryRemote?.name || peerDisplayName)}
                  videoTrack={primaryRemote?.videoTrack ?? null}
                  audioTrack={primaryRemote?.audioTrack ?? null}
                  muted={primaryRemote ? !primaryRemote.isMicEnabled : false}
                  cameraOff={primaryRemote ? !primaryRemote.isCameraEnabled : true}
                  compact
                  className="campus-call-pip-tile"
                  onClick={() => setSwappedLocalMain(false)}
                />
              ) : (
                <LiveKitMediaTile
                  name="You"
                  avatarUrl={myAvatarUrl}
                  initials={initialsFor(myName)}
                  videoTrack={state.media.localVideoTrack}
                  muted={!state.media.localAudioEnabled}
                  cameraOff={!state.media.localVideoEnabled}
                  mirror={state.media.facingMode === 'user'}
                  compact
                  className="campus-call-pip-tile"
                  onClick={() => setSwappedLocalMain(true)}
                />
              )}
            </div>
          </div>
        ) : (
          <div className={gridClass}>
            <LiveKitMediaTile
              name="You"
              avatarUrl={myAvatarUrl}
              initials={initialsFor(myName)}
              videoTrack={state.media.localVideoTrack}
              muted={!state.media.localAudioEnabled}
              cameraOff={!state.media.localVideoEnabled}
              isSpeaking={isLocalSpeaking}
              quality={state.media.localQuality}
              mirror={state.media.facingMode === 'user'}
            />

            {remoteMediaList.map((rp) => {
              const part = peerParticipants.find((p) => p.participant_identity === rp.identity || p.user_id === rp.userId)
              return (
                <LiveKitMediaTile
                  key={rp.identity}
                  name={rp.name}
                  avatarUrl={part?.profile?.avatar_url}
                  initials={initialsFor(rp.name)}
                  videoTrack={rp.videoTrack}
                  audioTrack={rp.audioTrack}
                  muted={!rp.isMicEnabled}
                  cameraOff={!rp.isCameraEnabled}
                  isSpeaking={rp.isSpeaking}
                  quality={rp.connectionQuality}
                />
              )
            })}

            {/* Show ringing / waiting invited group peers before they connect to LiveKit */}
            {peerParticipants
              .filter(
                (p) =>
                  !p.left_at &&
                  ['invited', 'ringing'].includes(p.invitation_status) &&
                  !remoteMediaList.some((r) => r.userId === p.user_id || r.identity === p.participant_identity),
              )
              .slice(0, Math.max(0, 6 - groupGridCount))
              .map((p) => {
                const display = p.profile?.full_name || p.profile?.username || 'Classmate'
                return (
                  <LiveKitMediaTile
                    key={p.id}
                    name={display}
                    avatarUrl={p.profile?.avatar_url}
                    initials={initialsFor(display, p.profile?.username)}
                    videoTrack={null}
                    cameraOff
                    subtitle={p.invitation_status === 'ringing' ? 'Ringing…' : 'Invited…'}
                  />
                )
              })}
          </div>
        )}
      </div>

      {/* Bottom Controls Dock */}
      <div className="campus-call-controls">
        <button
          type="button"
          className={`campus-call-ctrl-btn${!state.media.localAudioEnabled ? ' is-off' : ''}`}
          aria-label={state.media.localAudioEnabled ? 'Mute microphone' : 'Unmute microphone'}
          aria-pressed={!state.media.localAudioEnabled}
          onClick={() => void toggleMute()}
        >
          {state.media.localAudioEnabled ? <Mic size={21} /> : <MicOff size={21} />}
        </button>

        <button
          type="button"
          className={`campus-call-ctrl-btn${!state.media.localVideoEnabled ? ' is-off' : ''}`}
          aria-label={state.media.localVideoEnabled ? 'Turn camera off' : 'Turn camera on'}
          aria-pressed={!state.media.localVideoEnabled}
          onClick={() => void toggleCamera()}
        >
          {state.media.localVideoEnabled ? <Video size={21} /> : <VideoOff size={21} />}
        </button>

        <button
          type="button"
          className="campus-call-ctrl-btn"
          aria-label="Flip camera"
          disabled={!state.media.localVideoEnabled}
          onClick={() => void flipCamera()}
        >
          <RefreshCw size={20} />
        </button>

        {canSwitchAudioRoute && (
          <button
            type="button"
            className={`campus-call-ctrl-btn${audioRoute === 'earpiece' ? ' is-off' : ''}`}
            aria-label={`Audio output: ${audioRoute}`}
            title={`Audio output: ${audioRoute}`}
            onClick={() => void cycleAudioRoute()}
          >
            {audioRoute === 'earpiece' ? <VolumeX size={20} /> : <Volume2 size={20} />}
          </button>
        )}

        <button
          type="button"
          className="campus-call-ctrl-btn is-hangup"
          aria-label="End call"
          onClick={() => void hangupCall()}
        >
          <PhoneOff size={22} />
        </button>
      </div>

      {/* Group / Call Roster Drawer */}
      {rosterOpen && (
        <div className="campus-call-roster-scrim" onClick={() => setRosterOpen(false)}>
          <div className="campus-call-roster-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="campus-call-roster-head">
              <div>
                <b>Call Participants</b>
                <small>{peerDisplayName}</small>
              </div>
              <button type="button" className="campus-call-top-icon" aria-label="Close participants" onClick={() => setRosterOpen(false)}>
                <X size={18} />
              </button>
            </div>

            <div className="campus-call-roster-list">
              {state.participants.map((p) => {
                const display = p.user_id === myUserId
                  ? `${myName} (You)`
                  : (p.profile?.full_name || p.profile?.username || 'Student')
                const canKick = isGroup && canModerate && p.user_id !== myUserId && p.participant_role !== 'host' && !p.left_at && p.invitation_status !== 'removed'
                return (
                  <div className="campus-call-roster-row" key={p.id}>
                    <span className="avatar small">
                      <AvatarImage src={p.user_id === myUserId ? myAvatarUrl : p.profile?.avatar_url} fallback={initialsFor(display)} />
                    </span>
                    <div className="campus-call-roster-copy">
                      <b>{display}</b>
                      <small>
                        {p.participant_role === 'host' ? 'Host · ' : ''}
                        {p.left_at ? p.invitation_status : p.media_connection_status === 'connected' ? 'In call' : p.invitation_status}
                      </small>
                    </div>
                    {canKick && (
                      <button
                        type="button"
                        className="campus-call-kick-btn"
                        aria-label={`Remove ${display}`}
                        onClick={() => void removeParticipant(p.user_id)}
                      >
                        <UserMinus size={15} />
                        <span>Remove</span>
                      </button>
                    )}
                  </div>
                )
              })}
            </div>

            {isGroup && canModerate && state.phase !== 'ended' && (
              <button
                type="button"
                className="campus-call-end-all-btn"
                onClick={() => {
                  setRosterOpen(false)
                  void endCallForEveryone()
                }}
              >
                End call for everyone
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
