import { ArrowLeft, Crown, RotateCcw, Share2, Sparkles, Trophy } from 'lucide-react'
import AvatarImage from '../../../components/AvatarImage'
import type { SkRoomSnapshot } from '../types'

type Props = {
  snapshot: SkRoomSnapshot
  currentUserId: string
  busyAction: string | null
  onRematch: () => Promise<void>
  onExit: () => void
  onSharePost?: (body: string) => boolean
}

export default function SkribblSummary({
  snapshot,
  currentUserId,
  busyAction,
  onRematch,
  onExit,
  onSharePost,
}: Props) {
  const isHost = snapshot.hostId === currentUserId
  const ranked = [...snapshot.players].sort((a, b) => b.score - a.score)
  const winner = ranked[0] ?? null
  const me = ranked.find(p => p.userId === currentUserId) ?? null

  return (
    <div className="games-card sk-summary-card">
      <div className="sk-summary-hero">
        <span className="sk-summary-crown" aria-hidden="true">
          <Trophy size={28} />
        </span>
        <span className="games-eyebrow">MATCH COMPLETE</span>
        <h2>{winner && winner.score > 0 ? `${winner.displayName} Wins!` : 'Sketch Session Complete'}</h2>
        {me && me.xpEarned > 0 && (
          <div className="sk-xp-award-pill">
            <Sparkles size={14} /> +{me.xpEarned} CAMPUS XP Credited
          </div>
        )}
      </div>

      <ol className="sk-podium-list">
        {ranked.map((player, idx) => (
          <li
            key={player.id}
            className={`sk-podium-row ${idx === 0 ? 'rank-1' : ''} ${player.userId === currentUserId ? 'is-me' : ''}`}
          >
            <div className="sk-podium-left">
              <span className="sk-rank-num">#{idx + 1}</span>
              <AvatarImage
                src={player.avatarUrl}
                alt={player.displayName}
                className="sk-avatar"
                fallback={
                  <span className="sk-avatar-fallback">
                    {player.displayName.slice(0, 2).toUpperCase()}
                  </span>
                }
              />
              <div>
                <b>
                  {player.displayName}
                  {idx === 0 && player.score > 0 && <Crown size={13} className="sk-inline-crown" />}
                </b>
                <small>{player.xpEarned > 0 ? `+${player.xpEarned} XP earned` : 'Spectated'}</small>
              </div>
            </div>
            <strong className="sk-podium-score">{player.score} pts</strong>
          </li>
        ))}
      </ol>

      <div className="sk-summary-actions">
        <button type="button" className="games-cta-secondary" onClick={onExit}>
          <ArrowLeft size={14} /> Back to Skribbl Hub
        </button>

        {onSharePost && winner && (
          <button
            type="button"
            className="games-cta-secondary"
            onClick={() => {
              onSharePost(
                `Just finished a match of Skribbl Campus! 🏆 Top artist/guesser: ${winner.displayName} with ${winner.score} pts. 🎨`,
              )
            }}
          >
            <Share2 size={14} /> Share Result
          </button>
        )}

        {isHost && (
          <button
            type="button"
            className="games-cta-primary"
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
