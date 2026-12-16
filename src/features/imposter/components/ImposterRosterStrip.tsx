import { Check, Crown, Lock, Radio, Skull, WifiOff } from 'lucide-react'
import type { ImpPlayer, ImpRoomStatus } from '../types'
import { ImposterAgentPortrait } from './ImposterAgentArtwork'

type Props = {
  players: ImpPlayer[]
  currentUserId: string
  status: ImpRoomStatus
  currentClueUserId: string | null
  onlineUserIds: Set<string>
}

export default function ImposterRosterStrip({
  players,
  currentUserId,
  status,
  currentClueUserId,
  onlineUserIds,
}: Props) {
  const aliveCount = players.filter(p => !p.isEliminated && p.isActive).length
  const activeSpeaker =
    status === 'clue_round'
      ? players.find(p => p.userId === currentClueUserId) ?? null
      : null

  return (
    <section className="imp-roster-panel" aria-label="Active Players">
      {activeSpeaker ? (
        <div className="imp-spotlight-bar">
          <div className="imp-spotlight-left">
            <ImposterAgentPortrait
              userId={activeSpeaker.userId}
              displayName={activeSpeaker.displayName}
              avatarUrl={activeSpeaker.avatarUrl}
              tone="speaking"
              className="imp-spotlight-avatar"
            />
            <div className="imp-spotlight-copy">
              <span className="imp-spotlight-kicker">
                <Radio size={11} /> TRANSMITTING NOW
              </span>
              <strong>
                {activeSpeaker.displayName}
                {activeSpeaker.userId === currentUserId ? ' (Your Turn)' : ''}
              </strong>
            </div>
          </div>
          <span className="imp-count-tag">
            {aliveCount} alive / {players.length} in room
          </span>
        </div>
      ) : (
        <div className="imp-panel-kicker-row">
          <span className="imp-panel-kicker">STAGE LINEUP</span>
          <span className="imp-count-tag">
            {aliveCount} alive / {players.length} total
          </span>
        </div>
      )}

      <div
        className={`imp-agent-grid ${
          players.length > 8 ? 'dense' : players.length === 5 || players.length === 6 ? 'cols-3' : ''
        }`}
      >
        {players.map(p => {
          const online =
            p.userId === currentUserId ||
            onlineUserIds.has(p.userId) ||
            p.connectionState === 'online'
          const isTurn = status === 'clue_round' && currentClueUserId === p.userId
          const isSelf = p.userId === currentUserId

          let stateBadge = 'In Game'
          if (p.isEliminated) {
            stateBadge = p.revealedRole === 'imposter' ? 'Caught' : 'Out'
          } else if (!online) {
            stateBadge = 'Away'
          } else if (status === 'clue_round') {
            if (isTurn) stateBadge = 'On Mic'
            else if (p.hasSubmittedClue) stateBadge = 'Sent'
            else stateBadge = 'Wait'
          } else if (status === 'voting') {
            stateBadge = p.hasVoted ? 'Voted' : 'Picking'
          }

          const charTone = p.isEliminated
            ? 'eliminated'
            : isTurn
              ? 'speaking'
              : (status === 'clue_round' && p.hasSubmittedClue) || (status === 'voting' && p.hasVoted)
                ? 'celebrate'
                : 'normal'

          return (
            <div
              key={p.userId}
              className={`imp-agent-tile ${p.isEliminated ? 'eliminated' : ''} ${
                isTurn ? 'active-turn' : ''
              } ${isSelf ? 'is-me' : ''}`}
            >
              <div className="imp-agent-avatar-box">
                <ImposterAgentPortrait
                  userId={p.userId}
                  displayName={p.displayName}
                  avatarUrl={p.avatarUrl}
                  tone={charTone}
                  className="imp-agent-avatar"
                />
                <span className={`imp-presence-pip ${online ? 'online' : 'offline'}`} />
                {p.isHost && (
                  <span className="imp-tile-crown" title="Host">
                    <Crown size={9} />
                  </span>
                )}
              </div>

              <span className="imp-agent-name" title={p.displayName}>
                {p.displayName}
              </span>

              <span
                className={`imp-agent-state ${
                  isTurn
                    ? 'turn'
                    : (status === 'clue_round' && p.hasSubmittedClue) ||
                        (status === 'voting' && p.hasVoted)
                      ? 'done'
                      : p.isEliminated
                        ? 'dead'
                        : !online
                          ? 'offline'
                          : ''
                }`}
              >
                {p.isEliminated ? (
                  <>
                    <Skull size={9} /> {stateBadge}
                  </>
                ) : !online ? (
                  <>
                    <WifiOff size={9} /> {stateBadge}
                  </>
                ) : (status === 'clue_round' && p.hasSubmittedClue) ||
                  (status === 'voting' && p.hasVoted) ? (
                  <>
                    <Check size={9} /> {stateBadge}
                  </>
                ) : status === 'voting' ? (
                  <>
                    <Lock size={8} /> {stateBadge}
                  </>
                ) : (
                  stateBadge
                )}
              </span>
            </div>
          )
        })}
      </div>
    </section>
  )
}
