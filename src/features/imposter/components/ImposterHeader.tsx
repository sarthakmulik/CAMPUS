import { useState } from 'react'
import { AlertTriangle, ArrowLeft, Crown, LogOut, Radio, Volume2, VolumeX } from 'lucide-react'
import type { ImpRealtimeStatus } from '../api/impRealtime'
import type { ImpRoomStatus } from '../types'
import { ImposterRoundStartIllustration, ImposterVotingIllustration } from './ImposterAgentArtwork'
import { ImposterCountdownFuse, ImposterCountdownRing } from './ImposterVisuals'

type Props = {
  mode: 'hub' | 'lobby' | 'arena' | 'results'
  roomCode?: string
  phase?: ImpRoomStatus
  roundNo?: number
  phaseTitle?: string
  phaseHint?: string
  remainingMs?: number
  totalPhaseSec?: number
  realtimeStatus?: ImpRealtimeStatus
  muted: boolean
  canClaimHost?: boolean
  isHost?: boolean
  busyClaimHost?: boolean
  busyLeave?: boolean
  confirmTwoTapLeave?: boolean
  onToggleMute: () => void
  onBackOrLeave: () => void
  onClaimHost?: () => void
}

export default function ImposterHeader({
  mode,
  roomCode,
  phase,
  roundNo = 1,
  phaseTitle,
  phaseHint,
  remainingMs = 0,
  totalPhaseSec = 30,
  realtimeStatus = 'subscribed',
  muted,
  canClaimHost = false,
  isHost = false,
  busyClaimHost = false,
  busyLeave = false,
  confirmTwoTapLeave = false,
  onToggleMute,
  onBackOrLeave,
  onClaimHost,
}: Props) {
  const [leaveArmed, setLeaveArmed] = useState(false)

  const handleExitClick = () => {
    if (confirmTwoTapLeave && !leaveArmed) {
      setLeaveArmed(true)
      return
    }
    setLeaveArmed(false)
    onBackOrLeave()
  }

  return (
    <header className="imp-hud-header">
      <div className="imp-hud-topbar">
        <button
          type="button"
          className={`games-back-pill imp-hud-exit ${leaveArmed ? 'armed' : ''}`}
          disabled={busyLeave}
          onClick={handleExitClick}
          onBlur={() => setLeaveArmed(false)}
        >
          {mode === 'hub' ? <ArrowLeft size={15} /> : <LogOut size={14} />}
          <span>
            {mode === 'hub'
              ? 'Games'
              : leaveArmed
                ? 'Tap Again to Exit'
                : mode === 'results'
                  ? 'Exit Room'
                  : 'Leave'}
          </span>
        </button>

        {mode !== 'hub' && (
          <div className="imp-hud-telemetry">
            {roomCode && <span className="imp-hud-code">{roomCode}</span>}
            {mode === 'arena' && <span className="imp-hud-round">ROUND {Math.max(1, roundNo)}</span>}
          </div>
        )}

        <div className="imp-header-controls">
          {mode !== 'hub' && (
            <span className={`imp-sync-pill ${realtimeStatus}`}>
              <Radio size={11} />
              <span>
                {realtimeStatus === 'subscribed'
                  ? 'LIVE'
                  : realtimeStatus === 'connecting'
                    ? 'SYNC'
                    : 'RETRY'}
              </span>
            </span>
          )}

          <button
            type="button"
            className="imp-icon-btn"
            onClick={onToggleMute}
            aria-label={muted ? 'Unmute game audio' : 'Mute game audio'}
            title={muted ? 'Unmute audio' : 'Mute audio'}
          >
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
        </div>
      </div>

      {mode === 'arena' && phaseTitle && (
        <div className={`imp-hud-phase-bar phase-${phase ?? 'clue_round'}`}>
          <div className="imp-hud-phase-row">
            {phase === 'clue_round' && (
              <div className="imp-phase-mini-art" aria-hidden="true">
                <ImposterRoundStartIllustration />
              </div>
            )}
            {phase === 'voting' && (
              <div className="imp-phase-mini-art" aria-hidden="true">
                <ImposterVotingIllustration />
              </div>
            )}
            <div className="imp-phase-copy">
              <div className="imp-phase-kicker">
                <span className="imp-phase-dot" aria-hidden="true" />
                <span className="imp-phase-step">{phaseTitle.toUpperCase()}</span>
              </div>
              {phaseHint && <p className="imp-phase-sub">{phaseHint}</p>}
            </div>
            <ImposterCountdownRing remainingMs={remainingMs} totalSec={totalPhaseSec} />
          </div>
          <ImposterCountdownFuse remainingMs={remainingMs} totalSec={totalPhaseSec} />
        </div>
      )}

      {canClaimHost && !isHost && onClaimHost && (
        <div className="imp-host-alert" role="status">
          <div className="imp-host-alert-copy">
            <AlertTriangle size={15} />
            <span>Host connection lost — take over?</span>
          </div>
          <button
            type="button"
            className="games-cta-secondary games-xs-btn"
            disabled={busyClaimHost}
            onClick={onClaimHost}
          >
            <Crown size={13} /> Claim Host
          </button>
        </div>
      )}
    </header>
  )
}
