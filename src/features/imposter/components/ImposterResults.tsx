import { ArrowLeft, RotateCcw, Share2 } from 'lucide-react'
import type { ImpRoomSnapshot } from '../types'
import { formatImpCategory } from '../utils/imposterRules'
import {
  ImposterAgentPortrait,
  ImposterSceneArtwork,
  ImposterXpRewardBadge,
} from './ImposterAgentArtwork'

type Props = {
  snapshot: ImpRoomSnapshot
  currentUserId: string
  busyAction: string | null
  onRematch: () => Promise<void>
  onExit: () => void
  onSharePost?: (body: string) => boolean
}

export default function ImposterResults({
  snapshot,
  currentUserId,
  busyAction,
  onRematch,
  onExit,
  onSharePost,
}: Props) {
  const isHost = snapshot.hostId === currentUserId
  const me = snapshot.players.find(p => p.userId === currentUserId) ?? null
  const crewWon = snapshot.winnerSide === 'crew'
  const aborted = snapshot.winnerSide === 'aborted'
  const survivorsCount = snapshot.players.filter(p => p.isActive && !p.isEliminated).length
  const roundsPlayed = Math.max(1, snapshot.currentRound)

  const sortedPlayers = [...snapshot.players].sort((a, b) => {
    if (a.revealedRole === 'imposter' && b.revealedRole !== 'imposter') return -1
    if (b.revealedRole === 'imposter' && a.revealedRole !== 'imposter') return 1
    return a.seatIndex - b.seatIndex
  })

  return (
    <div className="imp-results-shell">
      <div className="imp-results-scroll">
        <section
          className={`imp-results-hero ${crewWon ? 'crew' : aborted ? 'aborted' : 'imposter'}`}
        >
          <ImposterSceneArtwork scene={crewWon ? 'victory' : aborted ? 'aborted' : 'defeat'} />
          <span className="imp-results-ribbon">
            {crewWon
              ? 'PARTY VICTORY'
              : aborted
                ? 'GAME ENDED EARLY'
                : 'IMPOSTER HEIST'}
          </span>
          <h2>
            {crewWon ? 'Crewmates Win!' : aborted ? 'Match Ended Early' : 'Imposters Win!'}
          </h2>
          {snapshot.winReason && <p className="imp-results-reason">{snapshot.winReason}</p>}

          {snapshot.revealedWord && (
            <div className="imp-word-reveal-box">
              <small>{formatImpCategory(snapshot.wordCategory)} · The Secret Word Was</small>
              <strong>{snapshot.revealedWord.toUpperCase()}</strong>
            </div>
          )}

          <div className="imp-results-stats-strip">
            <span className="imp-stat-chip">
              {roundsPlayed} Round{roundsPlayed === 1 ? '' : 's'}
            </span>
            <span className="imp-stat-chip">
              {survivorsCount}/{snapshot.players.length} Survived
            </span>
            {me && me.xpEarned > 0 && <ImposterXpRewardBadge xp={me.xpEarned} />}
          </div>
        </section>

        <section className="imp-surface-panel" aria-label="Final role breakdown">
          <div className="imp-panel-kicker-row">
            <span className="imp-panel-kicker">TRUE ROLES REVEALED</span>
            <span className="imp-count-tag">{snapshot.players.length} players</span>
          </div>

          <ul className="imp-results-list">
            {sortedPlayers.map(player => {
              const isImp = player.revealedRole === 'imposter'
              return (
                <li key={player.id} className={`imp-result-row imp-entry-pop ${isImp ? 'is-imp' : 'is-crew'}`}>
                  <div className="imp-roster-user">
                    <ImposterAgentPortrait
                      userId={player.userId}
                      displayName={player.displayName}
                      avatarUrl={player.avatarUrl}
                      tone={isImp ? 'imposter' : 'celebrate'}
                    />
                    <div className="imp-result-meta">
                      <div className="imp-roster-name">
                        <b>{player.displayName}</b>
                        {player.userId === currentUserId && <span className="imp-you-tag">YOU</span>}
                      </div>
                      <small>
                        {player.isEliminated ? 'Voted Out' : 'Made It to End'}
                        {player.xpEarned > 0 ? ` · +${player.xpEarned} XP` : ''}
                      </small>
                    </div>
                  </div>
                  <span className={`imp-role-tag ${isImp ? 'imp' : 'crew'}`}>
                    {isImp ? 'IMPOSTER' : 'CREW'}
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      </div>

      <div className="imp-results-actions">
        <button type="button" className="imp-arcade-btn slate" onClick={onExit}>
          <ArrowLeft size={14} /> Exit
        </button>

        {onSharePost && !aborted && snapshot.revealedWord && (
          <button
            type="button"
            className="imp-arcade-btn primary"
            onClick={() =>
              onSharePost(
                `${crewWon ? 'Crewmates caught the Imposter' : 'The Imposter fooled everyone'} in CAMPUS Imposter! Secret word was "${snapshot.revealedWord?.toUpperCase()}".`,
              )
            }
          >
            <Share2 size={14} /> Share Result
          </button>
        )}

        {isHost && (
          <button
            type="button"
            className="imp-arcade-btn gold"
            disabled={busyAction === 'rematch'}
            onClick={() => void onRematch()}
          >
            <RotateCcw size={14} /> {busyAction === 'rematch' ? 'Resetting…' : 'Play Again'}
          </button>
        )}
      </div>
    </div>
  )
}
