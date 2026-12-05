import { useEffect, useState, type FormEvent } from 'react'
import {
  Check,
  Clock,
  Flag,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Users,
  Wifi,
  X,
} from 'lucide-react'
import {
  isValidTdRoomCode,
  normalizeTdRoomCode,
  tdListFriendLobbies,
  tdListMyInvites,
} from '../api/tdApi'
import type {
  TdFriendLobbyCard,
  TdInviteCard,
  TdInvitePreview,
  TdReportType,
  TdRoomVisibility,
} from '../api/tdOnlineTypes'
import type { TdDifficulty } from '../types'
import { TD_MAX_PLAYERS, TD_MIN_PLAYERS } from '../types'

type CreateModalProps = {
  busy: boolean
  onCreate: (opts: { visibility: TdRoomVisibility; maxPlayers: number; difficulty: TdDifficulty }) => void
  onClose: () => void
}

export function OnlineCreateRoomModal({ busy, onCreate, onClose }: CreateModalProps) {
  const [visibility, setVisibility] = useState<TdRoomVisibility>('private')
  const [maxPlayers, setMaxPlayers] = useState(12)
  const [difficulty, setDifficulty] = useState<TdDifficulty>('medium')

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    onCreate({ visibility, maxPlayers, difficulty })
  }

  return (
    <div className="td-modal-backdrop" role="dialog" aria-modal="true" aria-label="Create Online Room" onClick={onClose}>
      <form className="td-sheet-card" onClick={e => e.stopPropagation()} onSubmit={handleSubmit}>
        <div className="td-sheet-head">
          <h2>Create Online Room</h2>
          <button type="button" className="td-icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="td-field">
          <span>Room Privacy</span>
          <div className="td-segmented">
            <button
              type="button"
              className={`td-seg-btn ${visibility === 'private' ? 'is-active' : ''}`}
              onClick={() => setVisibility('private')}
            >
              Private Code
            </button>
            <button
              type="button"
              className={`td-seg-btn ${visibility === 'friends' ? 'is-active' : ''}`}
              onClick={() => setVisibility('friends')}
            >
              Friends
            </button>
          </div>
          <small className="td-approval-note">
            {visibility === 'private'
              ? 'Only players with your 7-character code or invite can enter.'
              : 'Mutual friends on CAMPUS can discover & join while in lobby.'}
          </small>
        </div>

        <div className="td-field-row">
          <label className="td-field">
            <span>Max Players</span>
            <select value={maxPlayers} onChange={e => setMaxPlayers(Number(e.target.value))}>
              {Array.from({ length: TD_MAX_PLAYERS - TD_MIN_PLAYERS + 1 }, (_, idx) => TD_MAX_PLAYERS - idx).map(n => (
                <option key={n} value={n}>
                  {n} Players
                </option>
              ))}
            </select>
          </label>

          <label className="td-field">
            <span>Starting Difficulty</span>
            <select value={difficulty} onChange={e => setDifficulty(e.target.value as TdDifficulty)}>
              <option value="easy">Easy</option>
              <option value="medium">Medium</option>
              <option value="hard">Hard</option>
            </select>
          </label>
        </div>

        <button type="submit" className="td-gold-btn td-btn-lg" disabled={busy}>
          <Wifi size={18} />
          <span>{busy ? 'Creating Room...' : 'Create Room'}</span>
        </button>
      </form>
    </div>
  )
}

type JoinModalProps = {
  busy: boolean
  initialCode?: string
  onJoinCode: (code: string) => void
  onJoinRoomId: (roomId: string) => void
  onRespondInvite: (inviteId: string, accept: boolean) => void
  onClose: () => void
}

export function OnlineJoinRoomModal({
  busy,
  initialCode = '',
  onJoinCode,
  onJoinRoomId,
  onRespondInvite,
  onClose,
}: JoinModalProps) {
  const [code, setCode] = useState(normalizeTdRoomCode(initialCode))
  const [tab, setTab] = useState<'code' | 'friends' | 'invites'>('code')
  const [lobbies, setLobbies] = useState<TdFriendLobbyCard[]>([])
  const [invites, setInvites] = useState<TdInviteCard[]>([])
  const [loadingDiscovery, setLoadingDiscovery] = useState(false)
  const [discoveryErr, setDiscoveryErr] = useState<string | null>(null)

  const loadDiscovery = async () => {
    setLoadingDiscovery(true)
    setDiscoveryErr(null)
    try {
      const [friendRooms, myInvites] = await Promise.all([
        tdListFriendLobbies(),
        tdListMyInvites(),
      ])
      setLobbies(friendRooms)
      setInvites(myInvites)
    } catch (err) {
      setDiscoveryErr(err instanceof Error ? err.message : 'Could not load rooms.')
    } finally {
      setLoadingDiscovery(false)
    }
  }

  useEffect(() => {
    void loadDiscovery()
  }, [])

  const validCode = isValidTdRoomCode(code)

  return (
    <div className="td-modal-backdrop" role="dialog" aria-modal="true" aria-label="Join Online Room" onClick={onClose}>
      <div className="td-sheet-card" onClick={e => e.stopPropagation()}>
        <div className="td-sheet-head">
          <h2>Join Online Room</h2>
          <button type="button" className="td-icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="td-drawer-tabs td-three-tabs" role="tablist">
          <button
            type="button"
            className={`td-drawer-tab ${tab === 'code' ? 'is-active' : ''}`}
            onClick={() => setTab('code')}
          >
            <KeyRound size={13} /> Code
          </button>
          <button
            type="button"
            className={`td-drawer-tab ${tab === 'friends' ? 'is-active' : ''}`}
            onClick={() => setTab('friends')}
          >
            <Users size={13} /> Friends ({lobbies.length})
          </button>
          <button
            type="button"
            className={`td-drawer-tab ${tab === 'invites' ? 'is-active' : ''}`}
            onClick={() => setTab('invites')}
          >
            <Sparkles size={13} /> Invites ({invites.length})
          </button>
        </div>

        {tab === 'code' && (
          <form
            className="td-custom-form"
            onSubmit={e => {
              e.preventDefault()
              if (validCode && !busy) onJoinCode(code)
            }}
          >
            <label className="td-field">
              <span>7-Character Room Code</span>
              <input
                type="text"
                className="td-code-input"
                maxLength={7}
                autoCapitalize="characters"
                placeholder="E.g. CAMPUS7"
                value={code}
                onChange={e => setCode(normalizeTdRoomCode(e.target.value))}
                autoFocus
              />
            </label>
            <button type="submit" className="td-gold-btn td-btn-lg" disabled={!validCode || busy}>
              <span>{busy ? 'Joining Room...' : 'Join Room'}</span>
            </button>
          </form>
        )}

        {tab === 'friends' && (
          <div className="td-review-list">
            <div className="td-discovery-head">
              <small className="td-approval-note">Open friend lobbies</small>
              <button type="button" className="td-ghost-xs" onClick={() => void loadDiscovery()} aria-label="Refresh">
                <RefreshCw size={13} />
              </button>
            </div>
            {loadingDiscovery ? (
              <p className="td-empty-note">Checking active friend lobbies...</p>
            ) : discoveryErr ? (
              <p className="td-empty-note">{discoveryErr}</p>
            ) : lobbies.length === 0 ? (
              <p className="td-empty-note">No friend rooms open right now. Ask a friend for their 7-character code or create one!</p>
            ) : (
              lobbies.map(room => (
                <article key={room.roomId} className="td-review-item">
                  <div className="td-review-actions">
                    <div>
                      <b>{room.hostDisplayName}&apos;s Circle</b>
                      <small className="td-block-meta">
                        {room.playerCount}/{room.maxPlayers} players · {room.difficulty}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="td-gold-btn td-btn-sm"
                      disabled={busy}
                      onClick={() => onJoinRoomId(room.roomId)}
                    >
                      Join
                    </button>
                  </div>
                </article>
              ))
            )}
          </div>
        )}

        {tab === 'invites' && (
          <div className="td-review-list">
            {invites.length === 0 ? (
              <p className="td-empty-note">No pending Truth or Dare invitations right now.</p>
            ) : (
              invites.map(inv => (
                <article key={inv.inviteId} className="td-review-item">
                  <div className="td-review-actions">
                    <div>
                      <b>{inv.inviterDisplayName} invited you</b>
                      <small className="td-block-meta">
                        {inv.playerCount}/{inv.maxPlayers} players · {inv.difficulty}
                      </small>
                    </div>
                    <div className="td-review-btns">
                      <button
                        type="button"
                        className="td-reject-btn"
                        disabled={busy}
                        onClick={() => {
                          onRespondInvite(inv.inviteId, false)
                          setInvites(cur => cur.filter(x => x.inviteId !== inv.inviteId))
                        }}
                      >
                        Decline
                      </button>
                      <button
                        type="button"
                        className="td-approve-btn"
                        disabled={busy}
                        onClick={() => onRespondInvite(inv.inviteId, true)}
                      >
                        <Check size={13} /> Accept
                      </button>
                    </div>
                  </div>
                </article>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  )
}

type InvitePreviewProps = {
  preview: TdInvitePreview | null
  loading: boolean
  error: string | null
  busy: boolean
  onAccept: () => void
  onDecline: () => void
  onRetry?: () => void
  onDismiss: () => void
}

export function InviteLaunchSheet({
  preview,
  loading,
  error,
  busy,
  onAccept,
  onDecline,
  onRetry,
  onDismiss,
}: InvitePreviewProps) {
  return (
    <div className="td-modal-backdrop" role="dialog" aria-modal="true" aria-label="Room Invitation" onClick={onDismiss}>
      <div className="td-sheet-card" onClick={e => e.stopPropagation()}>
        <div className="td-sheet-head">
          <h2>Truth or Dare Invite</h2>
          <button type="button" className="td-icon-btn" onClick={onDismiss} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        {loading ? (
          <p className="td-empty-note">Checking invitation details...</p>
        ) : error ? (
          <>
            <p className="td-empty-note">{error}</p>
            {onRetry && (
              <button type="button" className="td-gold-btn td-btn-lg" onClick={onRetry} disabled={busy}>
                <RefreshCw size={16} /> Retry
              </button>
            )}
            <button type="button" className="td-glass-btn" onClick={onDismiss}>
              Close
            </button>
          </>
        ) : preview ? (
          <>
            <div className="td-invite-preview-box">
              <strong>{preview.inviterDisplayName} invited you to play</strong>
              <small>
                {preview.playerCount}/{preview.maxPlayers} players · {preview.difficulty} difficulty
              </small>
              {!preview.canJoin && preview.unavailableReason && (
                <p className="td-warn-inline">
                  <Clock size={13} /> {preview.unavailableReason}
                </p>
              )}
            </div>
            <div className="td-footer-cta">
              {preview.isSender ? (
                <button type="button" className="td-gold-btn td-btn-lg" onClick={onDismiss}>
                  Close
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="td-gold-btn td-btn-lg"
                    disabled={!preview.canJoin || busy}
                    onClick={onAccept}
                  >
                    <Check size={17} />
                    <span>{busy ? 'Joining...' : 'Accept & Join'}</span>
                  </button>
                  {preview.status === 'pending' && (
                    <button type="button" className="td-glass-btn" disabled={busy} onClick={onDecline}>
                      Decline Invitation
                    </button>
                  )}
                  <button type="button" className="td-glass-btn" disabled={busy} onClick={onDismiss}>
                    Dismiss
                  </button>
                </>
              )}
            </div>
          </>
        ) : null}
      </div>
    </div>
  )
}

type ReportSheetProps = {
  targetLabel: string
  reportType: TdReportType
  busy: boolean
  onSubmit: (reason: string) => void
  onClose: () => void
}

export function TdReportModal({ targetLabel, reportType, busy, onSubmit, onClose }: ReportSheetProps) {
  const [reason, setReason] = useState('')
  const clean = reason.trim()

  return (
    <div className="td-modal-backdrop" role="dialog" aria-modal="true" aria-label="Report Content" onClick={onClose}>
      <form
        className="td-sheet-card"
        onClick={e => e.stopPropagation()}
        onSubmit={e => {
          e.preventDefault()
          if (clean.length >= 3 && !busy) onSubmit(clean)
        }}
      >
        <div className="td-sheet-head">
          <h2>
            <ShieldAlert size={17} /> Report {reportType === 'custom_prompt' ? 'Prompt' : 'Behavior'}
          </h2>
          <button type="button" className="td-icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <p className="td-approval-note">Target: {targetLabel}</p>
        <label className="td-field">
          <span>Reason (3–300 characters)</span>
          <textarea
            rows={3}
            maxLength={300}
            placeholder="Describe why this breaks CAMPUS safety rules..."
            value={reason}
            onChange={e => setReason(e.target.value)}
            autoFocus
          />
        </label>
        <button type="submit" className="td-gold-btn td-btn-lg" disabled={clean.length < 3 || busy}>
          <Flag size={16} />
          <span>{busy ? 'Submitting...' : 'Submit Report'}</span>
        </button>
      </form>
    </div>
  )
}
