import { Check, Clock, ShieldAlert, SkipForward, Sparkles, Zap } from 'lucide-react'
import { TD_CATEGORY_MAP } from '../data/defaultPrompts'
import type { TdPlayer, TdPrompt } from '../types'

type Props = {
  selectedPlayer: TdPlayer
  prompt: TdPrompt
  canResolve?: boolean
  isHost?: boolean
  turnTimeoutElapsed?: boolean
  turnRemainingSec?: number | null
  onSkipStalledTurn?: () => void
  onReportPrompt?: () => void
  onComplete: () => void
  onSkip: () => void
}

function formatDifficultyLabel(diff: TdPrompt['difficulty']): string {
  return diff.charAt(0).toUpperCase() + diff.slice(1)
}

export default function ChallengeModal({
  selectedPlayer,
  prompt,
  canResolve = true,
  isHost = false,
  turnTimeoutElapsed = false,
  turnRemainingSec = null,
  onSkipStalledTurn,
  onReportPrompt,
  onComplete,
  onSkip,
}: Props) {
  const isTruth = prompt.type === 'truth'
  const category = TD_CATEGORY_MAP[prompt.categoryId]

  return (
    <section
      className={`td-screen td-challenge-screen ${isTruth ? 'is-truth' : 'is-dare'}`}
      aria-label={isTruth ? 'Truth Challenge' : 'Dare Challenge'}
    >
      <div className="td-challenge-player-pill">
        <span>For <b>{selectedPlayer.name}</b></span>
      </div>

      <article className={`td-challenge-card ${isTruth ? 'td-card-truth' : 'td-card-dare'}`}>
        <div className={`td-challenge-pill ${isTruth ? 'is-truth' : 'is-dare'}`}>
          {isTruth ? (
            <>
              <span aria-hidden="true">💋</span>
              <span>Truth</span>
            </>
          ) : (
            <>
              <Zap size={16} aria-hidden="true" />
              <span>Dare</span>
            </>
          )}
        </div>

        <p className="td-challenge-text">{prompt.text}</p>

        <div className="td-challenge-meta-row">
          <span className="td-meta-chip">
            {formatDifficultyLabel(prompt.difficulty)} · {category?.title ?? 'Classic'}
          </span>
          {prompt.isCustom && (
            <span className="td-custom-chip">
              <Sparkles size={11} /> Custom{prompt.submittedByName ? ` · ${prompt.submittedByName}` : ''}
            </span>
          )}
        </div>
      </article>

      {canResolve ? (
        <footer className="td-challenge-actions">
          <button type="button" className="td-glass-btn td-skip-btn" onClick={onSkip}>
            <SkipForward size={17} />
            <span>Skip</span>
          </button>

          <button type="button" className="td-gold-btn td-done-btn" onClick={onComplete}>
            <Check size={18} strokeWidth={2.8} />
            <span>Done</span>
          </button>
        </footer>
      ) : (
        <div className="td-waiting-block">
          <div className="td-waiting-pill">
            <Clock size={15} />
            <span>Waiting for {selectedPlayer.name} to finish...</span>
            {turnRemainingSec !== null && turnRemainingSec > 0 && (
              <small className={`td-turn-timer-pill ${turnRemainingSec <= 15 ? 'is-low' : ''}`}>
                {turnRemainingSec}s
              </small>
            )}
          </div>
          {isHost && turnTimeoutElapsed && onSkipStalledTurn && (
            <button type="button" className="td-glass-btn td-btn-sm" onClick={onSkipStalledTurn}>
              <SkipForward size={15} /> Host: Skip Stalled Turn
            </button>
          )}
        </div>
      )}

      {prompt.isCustom && onReportPrompt && (
        <button type="button" className="td-text-link" onClick={onReportPrompt}>
          <ShieldAlert size={14} /> Report Custom Question
        </button>
      )}
    </section>
  )
}
