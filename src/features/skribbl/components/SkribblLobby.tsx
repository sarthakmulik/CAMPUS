import { useState } from 'react'
import {
  Check, Copy, Crown, Globe, KeyRound, Lock, LogOut, Play, Share2, ShieldCheck, UserPlus, Users, X,
} from 'lucide-react'
import AvatarImage from '../../../components/AvatarImage'
import type {
  SkDifficulty,
  SkDrawTimeSec,
  SkInvitableFriend,
  SkRoomSnapshot,
  SkRoomVisibility,
} from '../types'

type Props = {
  snapshot: SkRoomSnapshot
  currentUserId: string
  onlineUserIds: Set<string>
  busyAction: string | null
  notify: (msg: string) => void
  onToggleReady: (nextReady: boolean) => Promise<void>
  onUpdateSettings: (
    rounds: number,
    drawTime: SkDrawTimeSec,
    difficulty: SkDifficulty,
    visibility: SkRoomVisibility,
  ) => Promise<void>
  onStartMatch: () => Promise<void>
  onLeaveOrKick: (targetUserId?: string) => Promise<void>
  onClaimHost: () => Promise<void>
  onLoadFriends: () => Promise<SkInvitableFriend[]>
  onSendInvites: (friendIds: string[]) => Promise<void>
  onSharePost?: (body: string) => boolean
}

const DRAW_TIMES: SkDrawTimeSec[] = [45, 60, 75, 90, 120]
const DIFFICULTIES: Array<{ key: SkDifficulty; label: string }> = [
  { key: 'mixed', label: 'Mixed' },
  { key: 'easy', label: 'Easy' },
  { key: 'medium', label: 'Medium' },
  { key: 'hard', label: 'Hard' },
]

export default function SkribblLobby({
  snapshot,
  currentUserId,
  onlineUserIds,
  busyAction,
  notify,
  onToggleReady,
  onUpdateSettings,
  onStartMatch,
  onLeaveOrKick,
  onClaimHost,
  onLoadFriends,
  onSendInvites,
  onSharePost,
}: Props) {
  const isHost = snapshot.hostId === currentUserId
  const me = snapshot.players.find(p => p.userId === currentUserId) ?? null
  const [inviteOpen, setInviteOpen] = useState(false)
  const [friends, setFriends] = useState<SkInvitableFriend[]>([])
  const [selectedFriends, setSelectedFriends] = useState<Set<string>>(new Set())
  const [loadingFriends, setLoadingFriends] = useState(false)
  const [confirmLeave, setConfirmLeave] = useState(false)

  const activePlayers = snapshot.players.filter(p => p.isActive)
  const unreadyCount = activePlayers.filter(p => !p.isHost && !p.isReady).length
  const canStart = isHost && activePlayers.length >= 2 && unreadyCount === 0

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(snapshot.code)
      notify(`Copied room code ${snapshot.code}.`)
    } catch {
      notify(`Room code: ${snapshot.code}`)
    }
  }

  const shareInviteLink = async () => {
    const url = `${window.location.origin}/#game/sk/${snapshot.code}`
    const text = `Join my Skribbl Campus room! Code: ${snapshot.code}\n${url}`
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Skribbl Campus', text, url })
        return
      } catch {
        /* ignore user cancel */
      }
    }
    try {
      await navigator.clipboard.writeText(text)
      notify('Copied invite link to clipboard.')
    } catch {
      if (onSharePost) {
        onSharePost(`Anyone down for Skribbl Campus? Join code: ${snapshot.code} 🎨 #game/sk/${snapshot.code}`)
      } else {
        notify(`Invite code: ${snapshot.code}`)
      }
    }
  }

  const openInviteModal = async () => {
    setInviteOpen(true)
    setLoadingFriends(true)
    setSelectedFriends(new Set())
    try {
      const list = await onLoadFriends()
      setFriends(list)
    } catch {
      notify('Could not load friends right now.')
    } finally {
      setLoadingFriends(false)
    }
  }

  return (
    <div className="sk-lobby-grid">
      <section className="games-card sk-lobby-hero">
        <div className="sk-room-code-bar">
          <div>
            <span className="games-eyebrow">
              {snapshot.visibility === 'public' ? (
                <><Globe size={11} /> PUBLIC ROOM</>
              ) : snapshot.visibility === 'friends' ? (
                <><Users size={11} /> FRIENDS ROOM</>
              ) : (
                <><Lock size={11} /> PRIVATE ROOM</>
              )}
            </span>
            <h2 className="sk-room-code-title">
              <KeyRound size={16} /> Code: <span>{snapshot.code}</span>
            </h2>
          </div>
          <div className="sk-code-actions">
            <button type="button" className="games-cta-secondary games-xs-btn" onClick={() => void copyCode()}>
              <Copy size={13} /> Copy
            </button>
            <button type="button" className="games-cta-secondary games-xs-btn" onClick={() => void shareInviteLink()}>
              <Share2 size={13} /> Share
            </button>
            <button type="button" className="games-cta-primary games-xs-btn" onClick={() => void openInviteModal()}>
              <UserPlus size={13} /> Invite
            </button>
          </div>
        </div>

        {snapshot.canClaimHost && (
          <div className="sk-host-claim-bar">
            <span>Host looks offline — take over host controls?</span>
            <button
              type="button"
              className="games-cta-primary games-xs-btn"
              disabled={busyAction === 'claim_host'}
              onClick={() => void onClaimHost()}
            >
              Claim Host
            </button>
          </div>
        )}
      </section>

      {/* Match Settings (Editable by Host, Viewable by All) */}
      <section className="games-card sk-settings-card" aria-label="Match settings">
        <div className="games-card-head">
          <b>Match Rules</b>
          <span className="games-muted-pill">{isHost ? 'Host Controls' : 'Configured by Host'}</span>
        </div>

        <div className="sk-setting-row">
          <label>Rounds</label>
          <div className="sk-pill-group">
            {[1, 2, 3, 5, 7].map(n => (
              <button
                key={n}
                type="button"
                className={`sk-opt-pill ${snapshot.roundCount === n ? 'on' : ''}`}
                disabled={!isHost || busyAction === 'settings'}
                onClick={() =>
                  void onUpdateSettings(n, snapshot.drawTimeSec, snapshot.difficulty, snapshot.visibility)
                }
              >
                {n}
              </button>
            ))}
          </div>
        </div>

        <div className="sk-setting-row">
          <label>Draw Time</label>
          <div className="sk-pill-group">
            {DRAW_TIMES.map(sec => (
              <button
                key={sec}
                type="button"
                className={`sk-opt-pill ${snapshot.drawTimeSec === sec ? 'on' : ''}`}
                disabled={!isHost || busyAction === 'settings'}
                onClick={() =>
                  void onUpdateSettings(snapshot.roundCount, sec, snapshot.difficulty, snapshot.visibility)
                }
              >
                {sec}s
              </button>
            ))}
          </div>
        </div>

        <div className="sk-setting-row">
          <label>Difficulty</label>
          <div className="sk-pill-group">
            {DIFFICULTIES.map(d => (
              <button
                key={d.key}
                type="button"
                className={`sk-opt-pill ${snapshot.difficulty === d.key ? 'on' : ''}`}
                disabled={!isHost || busyAction === 'settings'}
                onClick={() =>
                  void onUpdateSettings(snapshot.roundCount, snapshot.drawTimeSec, d.key, snapshot.visibility)
                }
              >
                {d.label}
              </button>
            ))}
          </div>
        </div>

        {isHost && (
          <div className="sk-setting-row">
            <label>Visibility</label>
            <div className="sk-pill-group">
              {(['private', 'friends', 'public'] as SkRoomVisibility[]).map(v => (
                <button
                  key={v}
                  type="button"
                  className={`sk-opt-pill ${snapshot.visibility === v ? 'on' : ''}`}
                  disabled={busyAction === 'settings'}
                  onClick={() =>
                    void onUpdateSettings(snapshot.roundCount, snapshot.drawTimeSec, snapshot.difficulty, v)
                  }
                >
                  {v.charAt(0).toUpperCase() + v.slice(1)}
                </button>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Player Roster */}
      <section className="games-card sk-roster-card" aria-label="Lobby players">
        <div className="games-card-head">
          <b>Players ({activePlayers.length}/{snapshot.maxPlayers})</b>
          <span className="games-muted-pill">Need 2+ ready</span>
        </div>

        <ul className="sk-roster-list">
          {activePlayers.map(player => {
            const online = onlineUserIds.has(player.userId) || player.connectionState === 'online'
            return (
              <li key={player.id} className="sk-roster-row">
                <div className="sk-roster-user">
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
                    <div className="sk-roster-name">
                      <b>{player.displayName}</b>
                      {player.isHost && (
                        <span className="sk-badge-host"><Crown size={11} /> Host</span>
                      )}
                    </div>
                    <small className={`sk-conn-dot ${online ? 'on' : 'off'}`}>
                      {online ? 'Connected' : 'Reconnecting…'}
                    </small>
                  </div>
                </div>

                <div className="sk-roster-actions">
                  <span className={`sk-ready-pill ${player.isHost || player.isReady ? 'ready' : ''}`}>
                    {player.isHost || player.isReady ? (
                      <><Check size={12} /> Ready</>
                    ) : (
                      'Waiting'
                    )}
                  </span>
                  {isHost && player.userId !== currentUserId && (
                    <button
                      type="button"
                      className="sk-icon-btn"
                      aria-label={`Remove ${player.displayName}`}
                      onClick={() => void onLeaveOrKick(player.userId)}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>

        <div className="sk-lobby-footer">
          {!confirmLeave ? (
            <button
              type="button"
              className="games-cta-secondary"
              disabled={busyAction === 'leave'}
              onClick={() => setConfirmLeave(true)}
            >
              <LogOut size={14} /> Leave
            </button>
          ) : (
            <button
              type="button"
              className="games-cta-secondary sk-danger-btn"
              disabled={busyAction === 'leave'}
              onClick={() => void onLeaveOrKick()}
            >
              <LogOut size={14} /> Confirm Leave
            </button>
          )}

          {!isHost && me && (
            <button
              type="button"
              className={`games-cta-primary ${me.isReady ? 'sk-ready-on' : ''}`}
              disabled={busyAction === 'ready'}
              onClick={() => void onToggleReady(!me.isReady)}
            >
              <ShieldCheck size={15} /> {me.isReady ? 'Ready ✓ (Tap to Unready)' : 'Tap Ready'}
            </button>
          )}

          {isHost && (
            <button
              type="button"
              className="games-cta-primary"
              disabled={!canStart || busyAction === 'start'}
              onClick={() => void onStartMatch()}
            >
              <Play size={15} />
              {busyAction === 'start'
                ? 'Starting…'
                : activePlayers.length < 2
                  ? 'Need 2+ Players'
                  : unreadyCount > 0
                    ? `Waiting (${unreadyCount} unready)`
                    : 'Start Match'}
            </button>
          )}
        </div>
      </section>

      {inviteOpen && (
        <div className="sk-modal-backdrop" role="dialog" aria-modal="true" aria-label="Invite friends">
          <div className="games-card sk-modal-card">
            <div className="games-card-head">
              <b>Invite Campus Friends</b>
              <button type="button" className="sk-icon-btn" onClick={() => setInviteOpen(false)}>
                <X size={16} />
              </button>
            </div>
            {loadingFriends ? (
              <p className="sk-muted-note">Loading mutual friends…</p>
            ) : friends.length === 0 ? (
              <p className="sk-muted-note">No mutual friends found right now — share your code `{snapshot.code}` directly!</p>
            ) : (
              <ul className="sk-friend-list">
                {friends.map(f => {
                  const selected = selectedFriends.has(f.userId)
                  const disabled = f.inRoom || f.alreadyInvited
                  return (
                    <li key={f.userId} className="sk-friend-row">
                      <div className="sk-roster-user">
                        <AvatarImage
                          src={f.avatarUrl}
                          alt={f.displayName}
                          className="sk-avatar sk-avatar-sm"
                          fallback={
                            <span className="sk-avatar-fallback sk-avatar-sm">
                              {f.displayName.slice(0, 2).toUpperCase()}
                            </span>
                          }
                        />
                        <div>
                          <b>{f.displayName}</b>
                          {f.username && <small>@{f.username}</small>}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`sk-opt-pill ${selected ? 'on' : ''}`}
                        disabled={disabled}
                        onClick={() => {
                          setSelectedFriends(prev => {
                            const next = new Set(prev)
                            if (next.has(f.userId)) next.delete(f.userId)
                            else next.add(f.userId)
                            return next
                          })
                        }}
                      >
                        {f.inRoom ? 'Joined' : f.alreadyInvited ? 'Invited' : selected ? 'Selected ✓' : 'Select'}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
            <div className="sk-modal-actions">
              <button type="button" className="games-cta-secondary" onClick={() => setInviteOpen(false)}>
                Close
              </button>
              <button
                type="button"
                className="games-cta-primary"
                disabled={selectedFriends.size === 0}
                onClick={async () => {
                  await onSendInvites(Array.from(selectedFriends))
                  setInviteOpen(false)
                }}
              >
                Send Invites ({selectedFriends.size})
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
