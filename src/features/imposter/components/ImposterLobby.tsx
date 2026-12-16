import { useEffect, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Crown,
  Flame,
  Globe,
  Lock,
  LogOut,
  Play,
  Share2,
  ShieldCheck,
  SlidersHorizontal,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import type {
  ImpClueTimeSec,
  ImpDiscussionTimeSec,
  ImpGameMode,
  ImpInvitableFriend,
  ImpRoomSnapshot,
  ImpRoomVisibility,
  ImpVoteTimeSec,
} from '../types'
import {
  ImposterAgentPortrait,
  ImposterEmptyLobbyIllustration,
  ImposterGameLogo,
} from './ImposterAgentArtwork'

function buildImpInviteLink(code: string): string {
  if (typeof window === 'undefined') return `#game/imp/${code}`
  return `${window.location.origin}${window.location.pathname}#game/imp/${code}`
}

type Props = {
  snapshot: ImpRoomSnapshot
  currentUserId: string
  onlineUserIds: Set<string>
  busyAction: string | null
  notify: (msg: string) => void
  onToggleReady: (nextReady: boolean) => Promise<void>
  onUpdateSettings: (patch: {
    mode: ImpGameMode
    visibility: ImpRoomVisibility
    imposterCountSetting: number
    revealCategory: boolean
    finalGuessEnabled: boolean
    clueTimeSec: ImpClueTimeSec
    discussionTimeSec: ImpDiscussionTimeSec
    voteTimeSec: ImpVoteTimeSec
  }) => Promise<void>
  onStartMatch: () => Promise<void>
  onLeaveOrKick: (targetUserId?: string) => Promise<void>
  onClaimHost: () => Promise<void>
  onLoadFriends: () => Promise<ImpInvitableFriend[]>
  onSendInvites: (friendIds: string[]) => Promise<void>
  onSharePost?: (body: string) => boolean
}

export default function ImposterLobby({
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
  const [copiedCode, setCopiedCode] = useState(false)
  const [confirmLeave, setConfirmLeave] = useState(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [loadingFriends, setLoadingFriends] = useState(false)
  const [friends, setFriends] = useState<ImpInvitableFriend[]>([])
  const [selectedFriends, setSelectedFriends] = useState<Set<string>>(new Set())
  const [rulesExpanded, setRulesExpanded] = useState(false)
  const [rulesTab, setRulesTab] = useState<'rules' | 'timers'>('rules')

  const isHost = snapshot.hostId === currentUserId
  const me = snapshot.players.find(p => p.userId === currentUserId) ?? null
  const activePlayers = snapshot.players.filter(p => p.isActive)
  const readyCount = activePlayers.filter(p => p.userId === snapshot.hostId || p.isReady).length
  const unreadyCount = activePlayers.filter(p => p.userId !== snapshot.hostId && !p.isReady).length
  const canStart = isHost && activePlayers.length >= snapshot.minPlayers && unreadyCount === 0
  const capacitySlots = Array.from({ length: snapshot.maxPlayers }, (_, idx) => idx)

  useEffect(() => {
    if (!confirmLeave) return
    const t = setTimeout(() => setConfirmLeave(false), 3500)
    return () => clearTimeout(t)
  }, [confirmLeave])

  const modeLabel =
    snapshot.mode === 'campus_chaos'
      ? 'Campus Chaos'
      : snapshot.mode === 'quick_match'
        ? 'Quick Match'
        : 'Classic Party'

  const visibilityLabel =
    snapshot.visibility === 'public'
      ? 'Public'
      : snapshot.visibility === 'friends'
        ? 'Friends'
        : 'Private'

  const VisibilityIcon =
    snapshot.visibility === 'public' ? Globe : snapshot.visibility === 'friends' ? Users : Lock

  const handleCopyCode = async () => {
    const shareLink = buildImpInviteLink(snapshot.code)
    try {
      await navigator.clipboard.writeText(shareLink || snapshot.code)
      setCopiedCode(true)
      notify(`Copied invite code ${snapshot.code}`)
      setTimeout(() => setCopiedCode(false), 2000)
    } catch {
      notify(`Room code: ${snapshot.code}`)
    }
  }

  const handleOpenInvite = async () => {
    setInviteOpen(true)
    setLoadingFriends(true)
    try {
      const list = await onLoadFriends()
      setFriends(list)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Unable to load friends right now')
    } finally {
      setLoadingFriends(false)
    }
  }

  const handleShare = () => {
    if (onSharePost) {
      const link = buildImpInviteLink(snapshot.code)
      const ok = onSharePost(
        `Join my Imposter! party room on CAMPUS! Room code: ${snapshot.code} — ${link}`,
      )
      if (ok) {
        notify('Shared invite to CAMPUS feed')
        return
      }
    }
    void handleCopyCode()
  }

  const applySetting = (
    patch: Partial<{
      mode: ImpGameMode
      visibility: ImpRoomVisibility
      imposterCountSetting: number
      revealCategory: boolean
      finalGuessEnabled: boolean
      clueTimeSec: ImpClueTimeSec
      discussionTimeSec: ImpDiscussionTimeSec
      voteTimeSec: ImpVoteTimeSec
    }>,
  ) => {
    if (!isHost) return
    void onUpdateSettings({
      mode: patch.mode ?? snapshot.mode,
      visibility: patch.visibility ?? snapshot.visibility,
      imposterCountSetting: patch.imposterCountSetting ?? snapshot.imposterCountSetting,
      revealCategory: patch.revealCategory ?? snapshot.revealCategory,
      finalGuessEnabled: patch.finalGuessEnabled ?? snapshot.finalGuessEnabled,
      clueTimeSec: patch.clueTimeSec ?? snapshot.clueTimeSec,
      discussionTimeSec: patch.discussionTimeSec ?? snapshot.discussionTimeSec,
      voteTimeSec: patch.voteTimeSec ?? snapshot.voteTimeSec,
    })
  }

  return (
    <div className="imp-lobby-stage">
      <div className="imp-lobby-scroll">
        {/* Party Ticket & Code Invite Banner */}
        <section className="imp-lobby-briefing" aria-label="Party room ticket">
          <div className="imp-briefing-top">
            <ImposterGameLogo compact />
            <div className="imp-briefing-badges">
              <span className={`imp-spec-badge ${snapshot.mode === 'campus_chaos' ? 'chaos' : ''}`}>
                {snapshot.mode === 'campus_chaos' && <Flame size={11} />}
                {modeLabel}
              </span>
              <span className="imp-spec-badge">
                <VisibilityIcon size={11} />
                {visibilityLabel}
              </span>
            </div>
          </div>

          <div className="imp-code-vault-row">
            <div className="imp-code-vault">
              <span className="imp-vault-kicker">CLEARANCE CODE</span>
              <strong className="imp-vault-digits">{snapshot.code}</strong>
            </div>
            <div className="imp-vault-actions">
              <button type="button" className="imp-vault-btn" onClick={handleCopyCode} title="Copy room code">
                {copiedCode ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedCode ? 'Copied!' : 'Copy'}</span>
              </button>
              <button type="button" className="imp-vault-btn highlight" onClick={handleOpenInvite} title="Invite friends">
                <UserPlus size={14} />
                <span>Invite</span>
              </button>
              <button
                type="button"
                className="imp-vault-btn icon-only"
                onClick={handleShare}
                aria-label="Share invite"
                title="Share invite"
              >
                <Share2 size={14} />
              </button>
            </div>
          </div>

          <div className="imp-capacity-bar" aria-label={`${activePlayers.length} of ${snapshot.maxPlayers} players`}>
            <div className="imp-capacity-track" aria-hidden="true">
              {capacitySlots.map(slot => (
                <span
                  key={slot}
                  className={`imp-capacity-cell ${slot < activePlayers.length ? 'filled' : ''} ${
                    slot < snapshot.minPlayers ? 'baseline' : ''
                  }`}
                />
              ))}
            </div>
            <span className="imp-capacity-meta">
              <b>{activePlayers.length}/{snapshot.maxPlayers}</b> SEATS · MIN {snapshot.minPlayers}
            </span>
          </div>
        </section>

        {/* Character Cast Stage */}
        <section className="imp-lobby-roster-panel" aria-label="Player cast lineup">
          <div className="imp-panel-kicker-row">
            <span className="imp-panel-kicker">
              <Users size={13} /> PARTY CAST ({activePlayers.length}/{snapshot.maxPlayers})
            </span>
            <span className="imp-count-tag">
              {readyCount}/{activePlayers.length} Ready
            </span>
          </div>

          {snapshot.canClaimHost && !isHost && (
            <div className="imp-host-claim-banner">
              <span>Host stepped away — claim host to start?</span>
              <button
                type="button"
                className="imp-arcade-btn primary games-xs-btn"
                disabled={busyAction === 'claim_host'}
                onClick={() => void onClaimHost()}
              >
                Claim Host
              </button>
            </div>
          )}

          <ul className="imp-lobby-cast-grid">
            {activePlayers.map(player => {
              const playerIsHost = player.userId === snapshot.hostId
              const isMe = player.userId === currentUserId
              const isOnline =
                onlineUserIds.has(player.userId) || player.connectionState !== 'disconnected'
              const isReady = playerIsHost || player.isReady
              return (
                <li
                  key={player.id}
                  className={`imp-cast-card imp-roster-enter ${isMe ? 'is-me' : ''} ${
                    isReady ? 'is-ready' : ''
                  }`}
                >
                  {isHost && !playerIsHost && (
                    <button
                      type="button"
                      className="imp-kick-btn cast-kick"
                      aria-label={`Remove ${player.displayName}`}
                      title={`Remove ${player.displayName}`}
                      disabled={busyAction === 'leave'}
                      onClick={() => void onLeaveOrKick(player.userId)}
                    >
                      <X size={12} />
                    </button>
                  )}

                  <div className="imp-cast-portrait-wrap">
                    <ImposterAgentPortrait
                      userId={player.userId}
                      displayName={player.displayName}
                      avatarUrl={player.avatarUrl}
                      tone={isReady ? 'celebrate' : 'normal'}
                    />
                    <span
                      className={`imp-presence-dot ${isOnline ? 'online' : 'away'}`}
                      aria-label={isOnline ? 'Online' : 'Offline'}
                    />
                    {playerIsHost && (
                      <span className="imp-cast-crown" title="Room Host">
                        <Crown size={10} />
                      </span>
                    )}
                  </div>

                  <div className="imp-cast-name-row">
                    <b>{player.displayName}</b>
                    {isMe && <span className="imp-you-tag">YOU</span>}
                  </div>

                  <span className={`imp-cast-status ${isReady ? 'ready' : 'wait'}`}>
                    {playerIsHost ? 'HOST' : isReady ? 'READY!' : 'WAITING…'}
                  </span>
                </li>
              )
            })}
          </ul>

          {activePlayers.length < snapshot.minPlayers && (
            <div className="imp-lobby-fill-nudge">
              <ImposterEmptyLobbyIllustration />
              <span>
                Invite {snapshot.minPlayers - activePlayers.length} more friend
                {snapshot.minPlayers - activePlayers.length === 1 ? '' : 's'} with code{' '}
                <b>{snapshot.code}</b> to start the show!
              </span>
            </div>
          )}
        </section>

        {/* Collapsible Party Rules */}
        <section className="imp-lobby-rules" aria-label="Game rules settings">
          <button
            type="button"
            className="imp-rules-header-btn"
            onClick={() => setRulesExpanded(v => !v)}
            aria-expanded={rulesExpanded}
          >
            <div className="imp-rules-summary-left">
              <span className="imp-panel-kicker">
                <SlidersHorizontal size={12} /> GAME RULES &amp; TIMERS
              </span>
              <span className="imp-rules-digest">
                {snapshot.imposterCountSetting === 0
                  ? 'Auto Imposters'
                  : `${snapshot.imposterCountSetting} Imposter`}{' '}
                · {snapshot.clueTimeSec}s Clue · {snapshot.discussionTimeSec}s Chat ·{' '}
                {snapshot.voteTimeSec}s Vote
              </span>
            </div>
            <span className="imp-rules-toggle-icon" aria-hidden="true">
              {rulesExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            </span>
          </button>

          {rulesExpanded && (
            <div className="imp-rules-body">
              {!isHost && (
                <p className="imp-muted-note imp-rules-readonly-note">
                  Set by Host · Last-Gasp Guess: <b>{snapshot.finalGuessEnabled ? 'ON' : 'OFF'}</b>{' '}
                  · Category Hint:{' '}
                  <b>{snapshot.revealCategory || snapshot.mode === 'campus_chaos' ? 'ON' : 'OFF'}</b>
                </p>
              )}

              {isHost && (
                <>
                  <div className="imp-rules-tabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rulesTab === 'rules'}
                      className={`imp-rules-tab ${rulesTab === 'rules' ? 'active' : ''}`}
                      onClick={() => setRulesTab('rules')}
                    >
                      Modes &amp; Rules
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rulesTab === 'timers'}
                      className={`imp-rules-tab ${rulesTab === 'timers' ? 'active' : ''}`}
                      onClick={() => setRulesTab('timers')}
                    >
                      Round Timers
                    </button>
                  </div>

                  {rulesTab === 'rules' ? (
                    <div className="imp-rules-matrix">
                      <div className="imp-setting-row">
                        <label>Mode</label>
                        <div className="imp-pill-group">
                          <button
                            type="button"
                            className={`imp-opt-pill ${snapshot.mode === 'classic' ? 'on' : ''}`}
                            disabled={busyAction === 'settings'}
                            onClick={() => applySetting({ mode: 'classic' })}
                          >
                            Classic Party
                          </button>
                          <button
                            type="button"
                            className={`imp-opt-pill ${snapshot.mode === 'campus_chaos' ? 'on' : ''}`}
                            disabled={busyAction === 'settings'}
                            onClick={() => applySetting({ mode: 'campus_chaos' })}
                          >
                            Campus Chaos
                          </button>
                        </div>
                      </div>

                      <div className="imp-setting-row">
                        <label>Imposters</label>
                        <div className="imp-pill-group">
                          <button
                            type="button"
                            className={`imp-opt-pill ${snapshot.imposterCountSetting === 0 ? 'on' : ''}`}
                            disabled={busyAction === 'settings'}
                            onClick={() => applySetting({ imposterCountSetting: 0 })}
                          >
                            Auto (1–2)
                          </button>
                          <button
                            type="button"
                            className={`imp-opt-pill ${snapshot.imposterCountSetting === 1 ? 'on' : ''}`}
                            disabled={busyAction === 'settings'}
                            onClick={() => applySetting({ imposterCountSetting: 1 })}
                          >
                            Always 1
                          </button>
                        </div>
                      </div>

                      <div className="imp-setting-row">
                        <label>Twists</label>
                        <div className="imp-pill-group">
                          <button
                            type="button"
                            className={`imp-opt-pill ${snapshot.revealCategory ? 'on' : ''}`}
                            disabled={busyAction === 'settings'}
                            onClick={() => applySetting({ revealCategory: !snapshot.revealCategory })}
                          >
                            Category Hint {snapshot.revealCategory ? 'ON' : 'OFF'}
                          </button>
                          <button
                            type="button"
                            className={`imp-opt-pill ${snapshot.finalGuessEnabled ? 'on' : ''}`}
                            disabled={busyAction === 'settings'}
                            onClick={() =>
                              applySetting({ finalGuessEnabled: !snapshot.finalGuessEnabled })
                            }
                          >
                            Last-Gasp Guess {snapshot.finalGuessEnabled ? 'ON' : 'OFF'}
                          </button>
                        </div>
                      </div>

                      {snapshot.mode !== 'quick_match' && (
                        <div className="imp-setting-row">
                          <label>Access</label>
                          <div className="imp-pill-group">
                            {(['private', 'friends', 'public'] as ImpRoomVisibility[]).map(v => (
                              <button
                                key={v}
                                type="button"
                                className={`imp-opt-pill ${snapshot.visibility === v ? 'on' : ''}`}
                                disabled={busyAction === 'settings'}
                                onClick={() => applySetting({ visibility: v })}
                              >
                                {v.charAt(0).toUpperCase() + v.slice(1)}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="imp-rules-matrix">
                      <div className="imp-setting-row">
                        <label>Clue Turn</label>
                        <div className="imp-pill-group">
                          {([25, 35, 45] as ImpClueTimeSec[]).map(sec => (
                            <button
                              key={sec}
                              type="button"
                              className={`imp-opt-pill ${snapshot.clueTimeSec === sec ? 'on' : ''}`}
                              disabled={busyAction === 'settings'}
                              onClick={() => applySetting({ clueTimeSec: sec })}
                            >
                              {sec}s
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="imp-setting-row">
                        <label>Discussion</label>
                        <div className="imp-pill-group">
                          {([30, 45, 60, 90] as ImpDiscussionTimeSec[]).map(sec => (
                            <button
                              key={sec}
                              type="button"
                              className={`imp-opt-pill ${
                                snapshot.discussionTimeSec === sec ? 'on' : ''
                              }`}
                              disabled={busyAction === 'settings'}
                              onClick={() => applySetting({ discussionTimeSec: sec })}
                            >
                              {sec}s
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="imp-setting-row">
                        <label>Voting</label>
                        <div className="imp-pill-group">
                          {([20, 30, 45] as ImpVoteTimeSec[]).map(sec => (
                            <button
                              key={sec}
                              type="button"
                              className={`imp-opt-pill ${snapshot.voteTimeSec === sec ? 'on' : ''}`}
                              disabled={busyAction === 'settings'}
                              onClick={() => applySetting({ voteTimeSec: sec })}
                            >
                              {sec}s
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Bottom Tactile Party Launch Bar */}
      <div className="imp-lobby-footer">
        {!confirmLeave ? (
          <button
            type="button"
            className="imp-arcade-btn slate imp-leave-btn"
            disabled={busyAction === 'leave'}
            onClick={() => setConfirmLeave(true)}
          >
            <LogOut size={15} /> Leave
          </button>
        ) : (
          <button
            type="button"
            className="imp-arcade-btn coral imp-leave-btn"
            disabled={busyAction === 'leave'}
            onClick={() => void onLeaveOrKick()}
          >
            <LogOut size={15} /> Confirm
          </button>
        )}

        {!isHost && me && (
          <button
            type="button"
            className={`imp-arcade-btn ${me.isReady ? 'emerald' : 'primary'} imp-launch-cta`}
            disabled={busyAction === 'ready'}
            onClick={() => void onToggleReady(!me.isReady)}
          >
            <ShieldCheck size={16} />
            {me.isReady ? 'Ready! (Tap to Undo)' : 'Ready Up!'}
          </button>
        )}

        {isHost && (
          <button
            type="button"
            className={`imp-arcade-btn ${canStart ? 'gold' : 'primary'} imp-launch-cta`}
            disabled={!canStart || busyAction === 'start'}
            onClick={() => void onStartMatch()}
          >
            <Play size={17} />
            {busyAction === 'start'
              ? 'Dealing Cards…'
              : activePlayers.length < snapshot.minPlayers
                ? `Need ${snapshot.minPlayers - activePlayers.length} More`
                : unreadyCount > 0
                  ? `Waiting (${unreadyCount} unready)`
                  : 'Start Match!'}
          </button>
        )}
      </div>

      {/* Invite Friends Modal */}
      {inviteOpen && (
        <div className="imp-modal-backdrop" role="dialog" aria-modal="true" aria-label="Invite friends">
          <div className="imp-modal-card">
            <div className="imp-modal-head">
              <h3>Invite CAMPUS Friends</h3>
              <button
                type="button"
                className="imp-icon-btn"
                onClick={() => setInviteOpen(false)}
                aria-label="Close invite dialog"
              >
                <X size={16} />
              </button>
            </div>
            {loadingFriends ? (
              <p className="imp-muted-note">Looking up friends…</p>
            ) : friends.length === 0 ? (
              <p className="imp-muted-note">
                No mutual friends online right now — share code {snapshot.code} directly!
              </p>
            ) : (
              <ul className="imp-friend-list">
                {friends.map(f => {
                  const selected = selectedFriends.has(f.userId)
                  const disabled = f.inRoom || f.alreadyInvited
                  return (
                    <li key={f.userId} className="imp-friend-row">
                      <div className="imp-roster-user">
                        <ImposterAgentPortrait
                          userId={f.userId}
                          displayName={f.displayName}
                          avatarUrl={f.avatarUrl}
                          className="sm"
                        />
                        <div>
                          <b>{f.displayName}</b>
                          {f.username && <small>@{f.username}</small>}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`imp-opt-pill ${selected ? 'on' : ''}`}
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
                        {f.inRoom
                          ? 'In Room'
                          : f.alreadyInvited
                            ? 'Invited'
                            : selected
                              ? 'Picked ✓'
                              : 'Invite'}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
            <div className="imp-modal-actions">
              <button type="button" className="imp-arcade-btn slate" onClick={() => setInviteOpen(false)}>
                Close
              </button>
              <button
                type="button"
                className="imp-arcade-btn primary"
                disabled={selectedFriends.size === 0}
                onClick={async () => {
                  await onSendInvites(Array.from(selectedFriends))
                  setInviteOpen(false)
                }}
              >
                Send ({selectedFriends.size})
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
