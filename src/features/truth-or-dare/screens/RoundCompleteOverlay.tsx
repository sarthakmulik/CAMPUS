import { ArrowRight, Check, Clock, Flag, SkipForward } from 'lucide-react'
import CelebrationParticles from '../components/CelebrationParticles'
import PlayerAvatar from '../components/PlayerAvatar'
import type { TdPlayer, TdRoundOutcome } from '../types'

type Props = {
  outcome: TdRoundOutcome | 'timeout_skipped' | 'cancelled'
  nextSpinner: TdPlayer
  roundNo: number
  canContinue?: boolean
  canEndGame?: boolean
  onContinue: () => void
  onEndGame: () => void
}

export default function RoundCompleteOverlay({
  outcome,
  nextSpinner,
  roundNo,
  canContinue = true,
  canEndGame = true,
  onContinue,
  onEndGame,
}: Props) {
  const skipped = outcome === 'skipped' || outcome === 'timeout_skipped' || outcome === 'cancelled'

  return (
    <section className="td-screen td-round-complete-screen" aria-label="Round Complete">
      <CelebrationParticles variant={skipped ? 'gold' : 'emerald'} />

      <div className="td-complete-center">
        <div className={`td-outcome-orb ${skipped ? 'is-skipped' : 'is-completed'}`} aria-hidden="true">
          {skipped ? <SkipForward size={34} /> : <Check size={38} strokeWidth={3} />}
        </div>

        <h2 className="td-complete-title">
          {outcome === 'timeout_skipped'
            ? 'Turn Timed Out'
            : skipped
              ? 'Challenge Skipped'
              : 'Challenge Completed!'}
        </h2>
        <p className="td-complete-sub">Round #{roundNo} recorded</p>

        <div className="td-nextup-block">
          <span className="td-nextup-label">Next up...</span>
          <PlayerAvatar player={nextSpinner} size="xl" isSpinner />
          <b className="td-nextup-name">{nextSpinner.name}</b>
          <small className="td-nextup-role">Now the Bottle Spinner</small>
        </div>
      </div>

      <footer className="td-footer-cta">
        {canContinue ? (
          <button type="button" className="td-gold-btn td-btn-lg" onClick={onContinue}>
            <span>Continue</span>
            <ArrowRight size={18} />
          </button>
        ) : (
          <div className="td-waiting-pill">
            <Clock size={15} />
            <span>Waiting for {nextSpinner.name} to continue...</span>
          </div>
        )}

        {canEndGame && (
          <button type="button" className="td-glass-btn" onClick={onEndGame}>
            <Flag size={16} />
            <span>End Game</span>
          </button>
        )}
      </footer>
    </section>
  )
}
