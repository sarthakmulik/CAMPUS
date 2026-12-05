import {
  ArrowLeft,
  Crown,
  Flag,
  PlusCircle,
  RotateCw,
  ShieldAlert,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react'
import BottleArenaCanvas from '../components/BottleArenaCanvas'
import type { TdPlayer, TdSpinPlan } from '../types'

type Props = {
  players: TdPlayer[]
  currentSpinnerId: string | null
  lastSelectedPlayerId: string | null
  disconnectedPlayerIds?: Set<string>
  roundNo: number
  bottleAngleDeg: number
  pendingSpin: TdSpinPlan | null
  pendingCustomCount: number
  approvedCustomCount: number
  sfxMuted: boolean
  canSpin?: boolean
  canEndGame?: boolean
  canClaimHost?: boolean
  turnTimeoutElapsed?: boolean
  turnRemainingSec?: number | null
  isHost?: boolean
  waitingLabel?: string
  onToggleMute: () => void
  onSpin: () => void
  onSpinComplete: () => void
  onOpenCustomDrawer: () => void
  onRequestBack: () => void
  onEndGame: () => void
  onClaimHost?: () => void
  onSkipStalledTurn?: () => void
  onOpenReport?: () => void
}

export default function BottleArenaScreen({
  players,
  currentSpinnerId,
  lastSelectedPlayerId,
  disconnectedPlayerIds,
  roundNo,
  bottleAngleDeg,
  pendingSpin,
  pendingCustomCount,
  approvedCustomCount,
  sfxMuted,
  canSpin = true,
  canEndGame = true,
  canClaimHost = false,
  turnTimeoutElapsed = false,
  turnRemainingSec = null,
  isHost = true,
  waitingLabel,
  onToggleMute,
  onSpin,
  onSpinComplete,
  onOpenCustomDrawer,
  onRequestBack,
  onEndGame,
  onClaimHost,
  onSkipStalledTurn,
  onOpenReport,
}: Props) {
  const spinner = players.find(p => p.id === currentSpinnerId) ?? players[0]
  const isSpinning = Boolean(pendingSpin)

  return (
    <section className="td-screen td-arena-screen" aria-label="Bottle Arena">
      <header className="td-topbar">
        <button
          type="button"
          className="td-icon-btn"
          onClick={onRequestBack}
          aria-label="Leave or return"
        >
          <ArrowLeft size={18} />
        </button>

        <div className="td-arena-status-pill">
          <span className="td-round-chip">Round {roundNo}</span>
          <span className="td-spinner-chip">
            Spinner: <b>{spinner?.name ?? 'Player'}</b>
          </span>
        </div>

        <div className="td-topbar-actions">
          <button
            type="button"
            className="td-icon-btn td-badge-btn"
            onClick={onOpenCustomDrawer}
            aria-label="Custom questions"
            title={`Custom Questions (${approvedCustomCount} active, ${pendingCustomCount} pending)`}
          >
            <PlusCircle size={17} />
            {pendingCustomCount > 0 && <span className="td-dot-badge">{pendingCustomCount}</span>}
          </button>
          <button
            type="button"
            className="td-icon-btn"
            onClick={onToggleMute}
            aria-label={sfxMuted ? 'Unmute sounds' : 'Mute sounds'}
          >
            {sfxMuted ? <VolumeX size={17} /> : <Volume2 size={17} />}
          </button>
          {onOpenReport && (
            <button
              type="button"
              className="td-icon-btn"
              onClick={onOpenReport}
              aria-label="Report room or player"
              title="Report"
            >
              <ShieldAlert size={16} />
            </button>
          )}
          {canEndGame && (
            <button
              type="button"
              className="td-icon-btn"
              onClick={onEndGame}
              aria-label="End game and view summary"
              title="End Game"
            >
              <Flag size={16} />
            </button>
          )}
        </div>
      </header>

      {!isHost && canClaimHost && onClaimHost && (
        <div className="td-resume-banner" role="alert">
          <div className="td-resume-copy">
            <span className="td-eyebrow">HOST DISCONNECTED</span>
            <strong>Claim Host control</strong>
          </div>
          <button type="button" className="td-gold-btn td-btn-sm" onClick={onClaimHost}>
            <Crown size={14} /> Claim
          </button>
        </div>
      )}

      <BottleArenaCanvas
        players={players}
        currentSpinnerId={currentSpinnerId}
        lastSelectedPlayerId={lastSelectedPlayerId}
        disconnectedPlayerIds={disconnectedPlayerIds}
        restingAngleDeg={bottleAngleDeg}
        pendingSpin={pendingSpin}
        canTapBottle={canSpin}
        onBottleTap={onSpin}
        onSpinComplete={onSpinComplete}
      />

      <footer className="td-arena-footer">
        {isSpinning ? (
          <>
            <button type="button" className="td-gold-btn td-spin-cta" disabled>
              <RotateCw size={20} className="td-spin-icon" />
              <span>Spinning...</span>
            </button>
            <p className="td-arena-subhint">Watch where the emerald bottle lands...</p>
          </>
        ) : canSpin ? (
          <>
            <button type="button" className="td-gold-btn td-spin-cta" onClick={onSpin}>
              <RotateCw size={20} />
              <span>Spin</span>
            </button>
            <p className="td-arena-subhint">
              {spinner?.name ?? 'Spinner'}, tap Spin or flick the bottle!
            </p>
          </>
        ) : (
          <>
            <div className="td-waiting-pill">
              <RotateCw size={16} className="td-wait-pulse" />
              <span>{waitingLabel ?? `Waiting for ${spinner?.name ?? 'spinner'}...`}</span>
              {turnRemainingSec !== null && turnRemainingSec > 0 && (
                <small className={`td-turn-timer-pill ${turnRemainingSec <= 15 ? 'is-low' : ''}`}>
                  {turnRemainingSec}s
                </small>
              )}
            </div>
            {isHost && turnTimeoutElapsed && onSkipStalledTurn && (
              <button
                type="button"
                className="td-glass-btn td-btn-sm"
                onClick={onSkipStalledTurn}
              >
                <SkipForward size={15} /> Skip Stalled Turn (90s+ elapsed)
              </button>
            )}
          </>
        )}
      </footer>
    </section>
  )
}
