import { Clock, SkipForward, Sparkles, Zap } from 'lucide-react'
import CelebrationParticles from '../components/CelebrationParticles'
import PlayerAvatar from '../components/PlayerAvatar'
import type { TdChoice, TdPlayer } from '../types'

type Props = {
  selectedPlayer: TdPlayer
  spinnerName: string
  canChoose?: boolean
  settlingRemainingMs?: number
  isHost?: boolean
  turnTimeoutElapsed?: boolean
  turnRemainingSec?: number | null
  onSkipStalledTurn?: () => void
  onChoose: (choice: TdChoice) => void
}

export default function PlayerRevealModal({
  selectedPlayer,
  spinnerName,
  canChoose = true,
  settlingRemainingMs = 0,
  isHost = false,
  turnTimeoutElapsed = false,
  turnRemainingSec = null,
  onSkipStalledTurn,
  onChoose,
}: Props) {
  const isSettling = settlingRemainingMs > 0

  return (
    <section className="td-screen td-reveal-screen" aria-label="Player Reveal">
      <CelebrationParticles variant="gold" />

      <div className="td-reveal-card">
        <span className="td-reveal-eyebrow">
          <Sparkles size={13} /> {spinnerName} spun onto...
        </span>

        <div className="td-reveal-avatar-stage">
          <PlayerAvatar player={selectedPlayer} size="xl" isSelected />
        </div>

        <h2 className="td-reveal-name">{selectedPlayer.name}</h2>
        <p className="td-reveal-sub">
          {canChoose
            ? isSettling
              ? `Bottle settling (${Math.ceil(settlingRemainingMs / 1000)}s)...`
              : "You're up! Choose your fate:"
            : `Waiting for ${selectedPlayer.name} to choose Truth or Dare...`}
        </p>

        {canChoose ? (
          <div className="td-choice-row">
            <button
              type="button"
              className="td-choice-btn td-truth-btn"
              disabled={isSettling}
              onClick={() => onChoose('truth')}
            >
              <span aria-hidden="true">💋</span>
              <span>Truth</span>
            </button>

            <button
              type="button"
              className="td-choice-btn td-dare-btn"
              disabled={isSettling}
              onClick={() => onChoose('dare')}
            >
              <Zap size={19} aria-hidden="true" />
              <span>Dare</span>
            </button>
          </div>
        ) : (
          <div className="td-waiting-pill">
            <Clock size={15} />
            <span>Turn active</span>
            {turnRemainingSec !== null && turnRemainingSec > 0 && (
              <small className={`td-turn-timer-pill ${turnRemainingSec <= 15 ? 'is-low' : ''}`}>
                {turnRemainingSec}s
              </small>
            )}
          </div>
        )}

        {isHost && turnTimeoutElapsed && onSkipStalledTurn && (
          <button type="button" className="td-glass-btn td-btn-sm" onClick={onSkipStalledTurn}>
            <SkipForward size={15} /> Host: Skip Stalled Turn
          </button>
        )}
      </div>
    </section>
  )
}
