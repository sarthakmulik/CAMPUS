import { Home, RotateCcw, Send, Share2, Trophy } from 'lucide-react'
import { Capacitor } from '@capacitor/core'
import { Share } from '@capacitor/share'
import CelebrationParticles from '../components/CelebrationParticles'
import PlayerAvatar from '../components/PlayerAvatar'
import { buildSafeCampusShareDraft, summarizeGameMetrics } from '../state/gameMachine'
import type { TdGameState } from '../types'

type Props = {
  state: TdGameState
  modeLabel?: string
  playAgainLabel?: string
  onPlayAgain: () => void
  onBackHome: () => void
  onSharePost?: (body: string) => boolean
  onNotify: (msg: string) => void
}

export default function GameSummaryScreen({
  state,
  modeLabel = 'Pass & Play',
  playAgainLabel = 'Play Again',
  onPlayAgain,
  onBackHome,
  onSharePost,
  onNotify,
}: Props) {
  const metrics = summarizeGameMetrics(state)
  const rankedPlayers = [...state.players].sort(
    (a, b) => b.truthsDone + b.daresDone - (a.truthsDone + a.daresDone),
  )

  const handlePostToCampus = () => {
    if (!onSharePost) return
    const draft = buildSafeCampusShareDraft(state)
    onSharePost(draft)
  }

  const handleShareResults = async () => {
    const summaryText = buildSafeCampusShareDraft(state)

    try {
      if (Capacitor.isNativePlatform()) {
        await Share.share({
          title: 'CAMPUS Truth or Dare Results',
          text: summaryText,
        })
        return
      }
      if (typeof navigator !== 'undefined' && navigator.share) {
        await navigator.share({
          title: 'CAMPUS Truth or Dare Results',
          text: summaryText,
        })
        return
      }
    } catch {
      /* fall through to clipboard if share cancelled/unsupported */
    }

    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(summaryText)
        onNotify('Match summary copied (private answers omitted)!')
        return
      }
    } catch {
      /* ignore clipboard error */
    }
    onNotify('Ready to share — use Post to CAMPUS anytime!')
  }

  return (
    <section className="td-screen td-summary-screen" aria-label="Game Summary">
      <CelebrationParticles variant="gold" />

      <div className="td-summary-hero">
        <div className="td-trophy-orb" aria-hidden="true">
          <Trophy size={42} />
        </div>
        <h2 className="td-summary-title">Game Complete!</h2>
        <p className="td-screen-subtitle">{state.players.length} Players · {modeLabel}</p>
      </div>

      <div className="td-stats-grid" role="region" aria-label="Session totals">
        <div className="td-stat-box">
          <small>Total Rounds</small>
          <b>{metrics.totalRounds}</b>
        </div>
        <div className="td-stat-box is-truth">
          <small>Truth</small>
          <b>{metrics.truths}</b>
        </div>
        <div className="td-stat-box is-dare">
          <small>Dare</small>
          <b>{metrics.dares}</b>
        </div>
        <div className="td-stat-box is-skip">
          <small>Skipped</small>
          <b>{metrics.skipped}</b>
        </div>
      </div>

      <div className="td-summary-sections">
        <div className="td-summary-panel">
          <h3>Player Scoreboard</h3>
          <ul className="td-scoreboard-list">
            {rankedPlayers.map(p => (
              <li key={p.id} className="td-score-row">
                <div className="td-score-player">
                  <PlayerAvatar player={p} size="sm" />
                  <span>{p.name}</span>
                </div>
                <div className="td-score-counts">
                  <span className="td-mini-pill is-truth">{p.truthsDone}T</span>
                  <span className="td-mini-pill is-dare">{p.daresDone}D</span>
                  {p.skipsUsed > 0 && (
                    <span className="td-mini-pill is-skip">{p.skipsUsed}S</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>

        {state.roundHistory.length > 0 && (
          <div className="td-summary-panel">
            <h3>Round History ({state.roundHistory.length})</h3>
            <ul className="td-history-list">
              {state.roundHistory.slice(0, 12).map(rec => (
                <li key={`${rec.roundNo}_${rec.promptId}`} className="td-history-row">
                  <div className="td-history-head">
                    <b>
                      #{rec.roundNo} · {rec.selectedName}
                    </b>
                    <span className={`td-type-tag is-${rec.choice}`}>
                      {rec.choice.toUpperCase()} · {rec.outcome === 'skipped' ? 'Skipped' : 'Done'}
                    </span>
                  </div>
                  <p>{rec.promptText}</p>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <footer className="td-footer-cta">
        <button type="button" className="td-gold-btn td-btn-lg" onClick={onPlayAgain}>
          <RotateCcw size={17} />
          <span>{playAgainLabel}</span>
        </button>

        <div className="td-summary-secondary-row">
          {onSharePost ? (
            <button type="button" className="td-glass-btn" onClick={handlePostToCampus}>
              <Send size={15} />
              <span>Post to CAMPUS</span>
            </button>
          ) : (
            <button type="button" className="td-glass-btn" onClick={onBackHome}>
              <Home size={16} />
              <span>Game Home</span>
            </button>
          )}
          <button type="button" className="td-glass-btn" onClick={() => void handleShareResults()}>
            <Share2 size={16} />
            <span>Share Results</span>
          </button>
        </div>

        {onSharePost && (
          <button type="button" className="td-glass-btn" onClick={onBackHome}>
            <Home size={16} />
            <span>Game Home</span>
          </button>
        )}
      </footer>
    </section>
  )
}
