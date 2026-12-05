import { useEffect, useState } from 'react'
import {
  ArrowLeft,
  Check,
  Copy,
  Crown,
  Play,
  PlusCircle,
  Settings2,
  Shuffle,
  UserPlus,
  UserX,
  WifiOff,
  X,
} from 'lucide-react'
import { Capacitor } from '@capacitor/core'
import { Share } from '@capacitor/share'
import { formatTdRpcError, tdListInvitableFriends } from '../api/tdApi'
import { TD_CATEGORIES } from '../data/defaultPrompts'
import type { TdInvitableFriend, TdOnlinePlayer, TdRoomSnapshot } from '../api/tdOnlineTypes'
import PlayerAvatar from '../components/PlayerAvatar'
import type { TdCategoryId, TdDifficulty } from '../types'

type Props = {
  snapshot: TdRoomSnapshot
  currentUserId: string
  onlineUserIds: Set<string>
  busy: boolean
  pendingCustomCount: number
  onLeave: () => void
  onToggleReady: (nextReady: boolean) => void
  onUpdateSetup: (input: {
    categoryIds: TdCategoryId[]
    difficulty: TdDifficulty
    allowCustomPrompts: boolean
    turnTimeoutSec: number
  }) => void
  onStartMatch: (firstSpinnerUserId: string | null) => void
  onKickPlayer: (targetUserId: string) => void
  onTransferHost: (targetUserId: string) => void
  onClaimHost: () => void
  onInviteFriends: (inviteeIds: string[]) => Promise<void>
  onOpenCustomDrawer: () => void
  onNotify: (msg: string) => void
}

function toTdPlayerCard(p: TdOnlinePlayer) {
  const parts = p.displayName.trim().split(/\s+/)
  const initials =
    parts.length > 1
      ? `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase()
      : p.displayName.slice(0, 2).toUpperCase() || '?'
  const palette = ['#f59e0b', '#ec4899', '#8b5cf6', '#10b981', '#38bdf8', '#fb7185']
  return {
    id: p.userId,
    name: p.displayName,
    initials,
    avatarUrl: p.avatarUrl,
    color: palette[p.seatIndex % palette.length],
    isHost: p.isHost,
    truthsDone: p.truthsDone,
    daresDone: p.daresDone,
    skipsUsed: p.skipsUsed,
  }
}

export default function OnlineLobbyScreen({
  snapshot,
  currentUserId,
  onlineUserIds,
  busy,
  pendingCustomCount,
  onLeave,
  onToggleReady,
  onUpdateSetup,
  onStartMatch,
  onKickPlayer,
  onTransferHost,
  onClaimHost,
  onInviteFriends,
  onOpenCustomDrawer,
  onNotify,
}: Props) {
  const isHost = snapshot.hostId === currentUserId
  const me = snapshot.players.find(p => p.userId === currentUserId)
  const readyCount = snapshot.players.filter(p => p.isReady).length
  const canHostStart =
    isHost &&
    snapshot.players.length >= 2 &&
    snapshot.players.every(p => p.isHost || p.isReady)

  const [setupOpen, setSetupOpen] = useState(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [firstSpinnerId, setFirstSpinnerId] = useState<string | null>(null)
  const [friends, setFriends] = useState<TdInvitableFriend[]>([])
  const [friendsLoading, setFriendsLoading] = useState(false)
  const [friendsError, setFriendsError] = useState<string | null>(null)
  const [friendSearch, setFriendSearch] = useState('')
  const [selectedFriends, setSelectedFriends] = useState<Set<string>>(new Set())

  const [draftCats, setDraftCats] = useState<TdCategoryId[]>(snapshot.selectedCategoryIds)
  const [draftDiff, setDraftDiff] = useState<TdDifficulty>(snapshot.difficulty)
  const [draftAllowCustom, setDraftAllowCustom] = useState<boolean>(snapshot.allowCustomPrompts)
  const [draftTimeoutSec, setDraftTimeoutSec] = useState<number>(snapshot.turnTimeoutSec)

  useEffect(() => {
    setDraftCats(snapshot.selectedCategoryIds)
    setDraftDiff(snapshot.difficulty)
    setDraftAllowCustom(snapshot.allowCustomPrompts)
    setDraftTimeoutSec(snapshot.turnTimeoutSec)
  }, [
    snapshot.selectedCategoryIds,
    snapshot.difficulty,
    snapshot.allowCustomPrompts,
    snapshot.turnTimeoutSec,
  ])

  const openFriendInvitePicker = async () => {
    setInviteOpen(true)
    setFriendSearch('')
    setFriendsError(null)
    setFriendsLoading(true)
    try {
      const list = await tdListInvitableFriends(snapshot.id)
      const inRoom = new Set(snapshot.players.map(p => p.userId))
      setFriends(list.filter(f => !inRoom.has(f.userId)))
    } catch (err) {
      setFriends([])
      setFriendsError(formatTdRpcError(err))
    } finally {
      setFriendsLoading(false)
    }
  }

  const handleCopyInvite = async () => {
    const url = `${window.location.origin}/#game/td/${snapshot.code}`
    const text = `Join my CAMPUS Truth or Dare circle! Room Code: ${snapshot.code}\n${url}`
    try {
      if (Capacitor.isNativePlatform()) {
        await Share.share({ title: `Truth or Dare (${snapshot.code})`, text })
        return
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        onNotify(`Copied room invite (${snapshot.code})!`)
        return
      }
    } catch {
      /* fall through */
    }
    onNotify(`Room Code: ${snapshot.code}`)
  }

  return (
    <section className="td-screen td-online-lobby-screen" aria-label="Online Lobby">
      <header className="td-topbar">
        <button type="button" className="td-icon-btn" onClick={onLeave} aria-label="Leave Lobby">
          <ArrowLeft size={18} />
        </button>

        <div className="td-room-code-badge">
          <small>Room:</small>
          <b>{snapshot.code}</b>
        </div>

        <button type="button" className="td-icon-pill" onClick={() => void handleCopyInvite()}>
          <Copy size={14} />
          <span>Copy Invite</span>
        </button>
      </header>

      {!isHost && snapshot.canClaimHost && (
        <div className="td-resume-banner" role="alert">
          <div className="td-resume-copy">
            <span className="td-eyebrow">HOST OFFLINE &gt; 60S</span>
            <strong>Host disconnected</strong>
          </div>
          <button type="button" className="td-gold-btn td-btn-sm" disabled={busy} onClick={onClaimHost}>
            <Crown size={14} /> Claim Host
          </button>
        </div>
      )}

      <div className="td-lobby-meta-bar">
        <span className="td-count-pill">
          {snapshot.players.length} / {snapshot.maxPlayers} Players · Ready: {readyCount}
        </span>
        <div className="td-lobby-tool-pills">
          <button
            type="button"
            className="td-icon-pill td-badge-btn"
            onClick={onOpenCustomDrawer}
          >
            <PlusCircle size={14} />
            <span>Custom Qs</span>
            {pendingCustomCount > 0 && <span className="td-dot-badge">{pendingCustomCount}</span>}
          </button>
          <button
            type="button"
            className="td-icon-pill"
            onClick={() => void openFriendInvitePicker()}
          >
            <UserPlus size={14} />
            <span>Invite</span>
          </button>
          {isHost && (
            <button type="button" className="td-icon-pill" onClick={() => setSetupOpen(true)}>
              <Settings2 size={14} />
              <span>Decks</span>
            </button>
          )}
        </div>
      </div>

      <div className="td-player-grid td-lobby-grid" role="list" aria-label="Lobby players">
        {snapshot.players.map(p => {
          const onlineNow = p.isConnected || onlineUserIds.has(p.userId)
          const avatarCard = toTdPlayerCard(p)
          return (
            <div key={p.userId} className="td-player-slot" role="listitem">
              <div className="td-player-avatar-wrap">
                <PlayerAvatar player={avatarCard} size="lg" isSpinner={p.isHost} dimmed={!onlineNow} />
                <span
                  className={`td-online-dot ${onlineNow ? 'is-on' : 'is-off'}`}
                  title={onlineNow ? 'Online' : 'Reconnecting'}
                >
                  {!onlineNow && <WifiOff size={9} />}
                </span>
                {isHost && p.userId !== currentUserId && (
                  <button
                    type="button"
                    className="td-slot-remove"
                    onClick={() => onKickPlayer(p.userId)}
                    aria-label={`Remove ${p.displayName}`}
                    title={`Kick ${p.displayName}`}
                  >
                    <UserX size={11} />
                  </button>
                )}
              </div>
              <span className="td-slot-label">
                <span>{p.userId === currentUserId ? 'You' : p.displayName}</span>
              </span>
              {p.isHost ? (
                <small className="td-host-tag">Host</small>
              ) : (
                <small className={`td-ready-tag ${p.isReady ? 'is-ready' : ''}`}>
                  {p.isReady ? 'Ready ✓' : 'Waiting...'}
                </small>
              )}
              {isHost && p.userId !== currentUserId && (
                <button
                  type="button"
                  className="td-make-host-link"
                  onClick={() => onTransferHost(p.userId)}
                >
                  Make Host
                </button>
              )}
            </div>
          )
        })}
      </div>

      <div className="td-deck-summary-strip">
        <span>
          <b>Difficulty:</b> {snapshot.difficulty}
        </span>
        <span>
          <b>Decks:</b> {snapshot.selectedCategoryIds.length} selected
        </span>
        <span>
          <b>Turn Timer:</b> {snapshot.turnTimeoutSec}s
        </span>
      </div>

      <footer className="td-footer-cta">
        {isHost ? (
          <>
            <div className="td-spinner-pick-strip">
              <small>First Spinner:</small>
              <select
                value={firstSpinnerId ?? ''}
                onChange={e => setFirstSpinnerId(e.target.value || null)}
              >
                <option value="">Randomize</option>
                {snapshot.players.map(p => (
                  <option key={p.userId} value={p.userId}>
                    {p.userId === currentUserId ? 'You' : p.displayName}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              className="td-gold-btn td-btn-lg"
              disabled={!canHostStart || busy}
              onClick={() => onStartMatch(firstSpinnerId)}
            >
              {firstSpinnerId ? <Play size={18} /> : <Shuffle size={18} />}
              <span>
                {busy
                  ? 'Starting...'
                  : snapshot.players.length < 2
                    ? 'Waiting for 2+ Players'
                    : !canHostStart
                      ? 'Waiting for Players Ready'
                      : 'Start Game'}
              </span>
            </button>
          </>
        ) : (
          <button
            type="button"
            className={me?.isReady ? 'td-glass-btn td-btn-lg' : 'td-gold-btn td-btn-lg'}
            disabled={busy}
            onClick={() => onToggleReady(!me?.isReady)}
          >
            <Check size={18} />
            <span>{me?.isReady ? 'Ready ✓ (Tap to Unready)' : 'Mark Ready'}</span>
          </button>
        )}
      </footer>

      {setupOpen && isHost && (
        <div className="td-modal-backdrop" role="dialog" aria-modal="true" aria-label="Room Deck Setup" onClick={() => setSetupOpen(false)}>
          <div className="td-sheet-card" onClick={e => e.stopPropagation()}>
            <div className="td-sheet-head">
              <h2>Decks &amp; Settings</h2>
              <button type="button" className="td-icon-btn" onClick={() => setSetupOpen(false)} aria-label="Close">
                <X size={18} />
              </button>
            </div>

            <div className="td-category-list">
              {TD_CATEGORIES.map(cat => {
                const active = draftCats.includes(cat.id)
                return (
                  <button
                    key={cat.id}
                    type="button"
                    className={`td-category-card ${active ? 'is-active' : ''}`}
                    onClick={() => {
                      setDraftCats(cur => {
                        if (cur.includes(cat.id)) {
                          return cur.length > 1 ? cur.filter(x => x !== cat.id) : cur
                        }
                        return [...cur, cat.id]
                      })
                    }}
                  >
                    <span className="td-category-icon" style={{ backgroundColor: `${cat.accent}24` }}>
                      {cat.emoji}
                    </span>
                    <div className="td-category-copy">
                      <b>{cat.title}</b>
                      <small>{cat.subtitle}</small>
                    </div>
                    <span className={`td-check-circle ${active ? 'is-checked' : ''}`}>
                      {active && <Check size={14} strokeWidth={3} />}
                    </span>
                  </button>
                )
              })}
            </div>

            <div className="td-field-row">
              <label className="td-field">
                <span>Difficulty</span>
                <select value={draftDiff} onChange={e => setDraftDiff(e.target.value as TdDifficulty)}>
                  <option value="easy">Easy</option>
                  <option value="medium">Medium</option>
                  <option value="hard">Hard</option>
                </select>
              </label>

              <label className="td-field">
                <span>Turn Timeout</span>
                <select value={draftTimeoutSec} onChange={e => setDraftTimeoutSec(Number(e.target.value))}>
                  <option value={60}>60s</option>
                  <option value={90}>90s (Default)</option>
                  <option value={120}>120s</option>
                  <option value={180}>180s</option>
                </select>
              </label>
            </div>

            <label className="td-toggle-row">
              <input
                type="checkbox"
                checked={draftAllowCustom}
                onChange={e => setDraftAllowCustom(e.target.checked)}
              />
              <span>Allow players to submit custom questions (Host approval required)</span>
            </label>

            <button
              type="button"
              className="td-gold-btn td-btn-lg"
              disabled={busy}
              onClick={() => {
                onUpdateSetup({
                  categoryIds: draftCats,
                  difficulty: draftDiff,
                  allowCustomPrompts: draftAllowCustom,
                  turnTimeoutSec: draftTimeoutSec,
                })
                setSetupOpen(false)
              }}
            >
              Save Settings
            </button>
          </div>
        </div>
      )}

      {inviteOpen && (
        <div className="td-modal-backdrop" role="dialog" aria-modal="true" aria-label="Invite Mutual Friends" onClick={() => setInviteOpen(false)}>
          <div className="td-sheet-card" onClick={e => e.stopPropagation()}>
            <div className="td-sheet-head">
              <h2>Invite Friends</h2>
              <button type="button" className="td-icon-btn" onClick={() => setInviteOpen(false)} aria-label="Close">
                <X size={18} />
              </button>
            </div>

            {friends.length >= 5 && (
              <label className="td-field">
                <input
                  type="search"
                  placeholder="Search friends by name or @username..."
                  value={friendSearch}
                  onChange={e => setFriendSearch(e.target.value)}
                />
              </label>
            )}

            {friendsLoading ? (
              <p className="td-empty-note">Loading eligible friends...</p>
            ) : friendsError ? (
              <p className="td-empty-note">{friendsError}</p>
            ) : friends.length === 0 ? (
              <p className="td-empty-note">
                No eligible mutual friends or DM contacts outside this room yet. Follow/DM a friend first or share the room code!
              </p>
            ) : (
              <div className="td-review-list">
                {friends
                  .filter(f => {
                    const q = friendSearch.trim().toLowerCase()
                    if (!q) return true
                    return (
                      f.displayName.toLowerCase().includes(q) ||
                      (f.username ?? '').toLowerCase().includes(q)
                    )
                  })
                  .map(f => {
                    const picked = selectedFriends.has(f.userId)
                    return (
                      <button
                        key={f.userId}
                        type="button"
                        className={`td-category-card ${picked ? 'is-active' : ''}`}
                        onClick={() => {
                          setSelectedFriends(cur => {
                            const next = new Set(cur)
                            if (next.has(f.userId)) next.delete(f.userId)
                            else if (next.size < 10) next.add(f.userId)
                            return next
                          })
                        }}
                      >
                        <div className="td-category-copy">
                          <b>
                            {f.displayName}
                            {f.alreadyInvited ? ' · Sent' : ''}
                          </b>
                          <small>
                            {f.username ? `@${f.username} · ` : ''}
                            {f.isMutual ? 'Mutual friend' : 'DM friend'} · Sends to Chats
                          </small>
                        </div>
                        <span className={`td-check-circle ${picked ? 'is-checked' : ''}`}>
                          {picked && <Check size={14} />}
                        </span>
                      </button>
                    )
                  })}
              </div>
            )}

            <button
              type="button"
              className="td-gold-btn td-btn-lg"
              disabled={selectedFriends.size === 0 || busy}
              onClick={() => {
                void onInviteFriends([...selectedFriends]).then(() => {
                  setSelectedFriends(new Set())
                  setInviteOpen(false)
                })
              }}
            >
              Send {selectedFriends.size > 0 ? `${selectedFriends.size} ` : ''}Invite to Chat
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
