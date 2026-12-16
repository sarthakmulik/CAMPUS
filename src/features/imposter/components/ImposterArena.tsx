import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  Clock,
  Lock,
  MessageSquare,
  Radio,
  Send,
  ShieldAlert,
  Skull,
  Sparkles,
  Vote,
} from 'lucide-react'
import { gameHaptic } from '../../../platform/haptics'
import { onAppPause, onAppResume } from '../../../platform/lifecycle'
import type { ImpRealtimeStatus } from '../api/impRealtime'
import {
  isImpSfxMuted,
  playImpClueSendSfx,
  playImpEliminationSfx,
  playImpPhaseShiftSfx,
  playImpRoleRevealSfx,
  playImpTickSfx,
  playImpVoteCastSfx,
  setImpSfxMuted,
} from '../audio/impSoundEngine'
import type { ImpMySecret, ImpPlayer, ImpRoomSnapshot, ImpRoomStatus } from '../types'
import {
  computeImpClockOffsetMs,
  computeImpRemainingMs,
  formatImpCategory,
} from '../utils/imposterRules'
import { ImposterAgentPortrait, ImposterSceneArtwork } from './ImposterAgentArtwork'
import ImposterHeader from './ImposterHeader'
import ImposterRoleCard from './ImposterRoleCard'
import ImposterRosterStrip from './ImposterRosterStrip'

type Props = {
  snapshot: ImpRoomSnapshot
  secret: ImpMySecret | null
  currentUserId: string
  onlineUserIds: Set<string>
  realtimeStatus?: ImpRealtimeStatus
  busyAction: string | null
  notify: (msg: string) => void
  onSubmitClue: (clue: string) => Promise<void>
  onSendChat: (message: string) => Promise<void>
  onSubmitVote: (targetUserId: string) => Promise<void>
  onSubmitFinalGuess: (wordGuess: string) => Promise<void>
  onClaimHost: () => Promise<void>
  onLeave: () => Promise<void>
  onForceTick: () => Promise<void>
}

const PHASE_META: Record<
  Exclude<ImpRoomStatus, 'lobby' | 'results' | 'expired'>,
  { label: string; hint: string }
> = {
  role_reveal: {
    label: 'Role Deal',
    hint: 'Check your secret card before the first clue begins!',
  },
  clue_round: {
    label: 'Clue Stage',
    hint: 'Give one short clue — sound legit without spilling the word.',
  },
  discussion: {
    label: 'Hot Seat Chat',
    hint: 'Question shaky clues and spot who is improvising!',
  },
  voting: {
    label: 'Secret Ballot',
    hint: 'Vote out the suspect! Ties protect everyone this round.',
  },
  vote_reveal: {
    label: 'Stage Reveal',
    hint: 'Votes counted — unmasking the ejected player!',
  },
  final_guess: {
    label: 'Last-Chance Steal',
    hint: 'Caught Imposter gets one shot to guess the secret word!',
  },
}

export default function ImposterArena({
  snapshot,
  secret,
  currentUserId,
  onlineUserIds,
  realtimeStatus = 'subscribed',
  busyAction,
  onSubmitClue,
  onSendChat,
  onSubmitVote,
  onSubmitFinalGuess,
  onClaimHost,
  onLeave,
  onForceTick,
}: Props) {
  const [clueInput, setClueInput] = useState('')
  const [chatInput, setChatInput] = useState('')
  const [finalGuessInput, setFinalGuessInput] = useState('')
  const [muted, setMuted] = useState(() => isImpSfxMuted())
  const [selectedVoteId, setSelectedVoteId] = useState<string | null>(null)
  const [remainingMs, setRemainingMs] = useState(() =>
    computeImpRemainingMs(snapshot.phaseEndsAt, computeImpClockOffsetMs(snapshot.serverNow)),
  )
  const [mobileCommsTab, setMobileCommsTab] = useState<'chat' | 'clues'>('chat')
  const [votingPeekTab, setVotingPeekTab] = useState<'ballot' | 'clues' | 'chat'>('ballot')
  const [clueSentBanner, setClueSentBanner] = useState<string | null>(null)

  const clockOffsetRef = useRef(0)
  const pausedRef = useRef(typeof document !== 'undefined' ? document.hidden : false)
  const zeroTickKeyRef = useRef<string | null>(null)
  const lastPhaseKeyRef = useRef<string | null>(null)
  const lastRoleMatchRef = useRef<number | null>(null)
  const lastElimKeyRef = useRef<string | null>(null)
  const lastTickSecRef = useRef<number | null>(null)
  const chatEndRef = useRef<HTMLDivElement | null>(null)

  const me = useMemo(
    () => snapshot.players.find(p => p.userId === currentUserId) ?? null,
    [snapshot.players, currentUserId],
  )
  const isHost = snapshot.hostId === currentUserId
  const currentTurnPlayer = useMemo(
    () => snapshot.players.find(p => p.userId === snapshot.currentClueUserId) ?? null,
    [snapshot.players, snapshot.currentClueUserId],
  )

  const playerMap = useMemo(() => {
    const map = new Map<string, ImpPlayer>()
    for (const p of snapshot.players) map.set(p.userId, p)
    return map
  }, [snapshot.players])

  const cluesByPlayer = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const c of snapshot.clues) {
      const list = map.get(c.userId) ?? []
      list.push(c.clueText)
      map.set(c.userId, list)
    }
    return map
  }, [snapshot.clues])

  const totalPhaseSec = useMemo(() => {
    switch (snapshot.status) {
      case 'role_reveal':
        return 7
      case 'clue_round':
        return snapshot.clueTimeSec
      case 'discussion':
        return snapshot.discussionTimeSec
      case 'voting':
        return snapshot.voteTimeSec
      case 'vote_reveal':
        return 7
      case 'final_guess':
        return 20
      default:
        return 30
    }
  }, [snapshot.status, snapshot.clueTimeSec, snapshot.discussionTimeSec, snapshot.voteTimeSec])

  useEffect(() => {
    clockOffsetRef.current = computeImpClockOffsetMs(snapshot.serverNow)
    setRemainingMs(computeImpRemainingMs(snapshot.phaseEndsAt, clockOffsetRef.current))
    lastTickSecRef.current = null
  }, [snapshot.serverNow, snapshot.phaseEndsAt, snapshot.status, snapshot.currentClueIndex])

  useEffect(() => {
    const syncRemaining = () => {
      if (pausedRef.current) return
      setRemainingMs(computeImpRemainingMs(snapshot.phaseEndsAt, clockOffsetRef.current))
    }

    const interval = setInterval(syncRemaining, 250)
    const unsubPause = onAppPause(() => {
      pausedRef.current = true
    })
    const unsubResume = onAppResume(() => {
      pausedRef.current = false
      syncRemaining()
      void onForceTick()
    })

    return () => {
      clearInterval(interval)
      unsubPause()
      unsubResume()
    }
  }, [snapshot.phaseEndsAt, onForceTick])

  useEffect(() => {
    const secs = Math.ceil(remainingMs / 1000)
    if (secs >= 1 && secs <= 5 && lastTickSecRef.current !== secs) {
      lastTickSecRef.current = secs
      playImpTickSfx()
    }
  }, [remainingMs])

  useEffect(() => {
    if (!snapshot.phaseEndsAt) return
    const key = `${snapshot.matchNo}:${snapshot.status}:${snapshot.currentRound}:${snapshot.currentClueIndex}:${snapshot.phaseEndsAt}`
    if (remainingMs <= 0 && zeroTickKeyRef.current !== key) {
      zeroTickKeyRef.current = key
      void onForceTick()
      const retry = setTimeout(() => {
        if (zeroTickKeyRef.current === key) void onForceTick()
      }, 1100)
      return () => clearTimeout(retry)
    }
    return undefined
  }, [
    remainingMs,
    snapshot.matchNo,
    snapshot.status,
    snapshot.currentRound,
    snapshot.currentClueIndex,
    snapshot.phaseEndsAt,
    onForceTick,
  ])

  useEffect(() => {
    const phaseKey = `${snapshot.matchNo}:${snapshot.status}:${snapshot.currentRound}:${snapshot.currentClueIndex}`
    if (lastPhaseKeyRef.current && lastPhaseKeyRef.current !== phaseKey) {
      playImpPhaseShiftSfx()
    }
    lastPhaseKeyRef.current = phaseKey
  }, [snapshot.matchNo, snapshot.status, snapshot.currentRound, snapshot.currentClueIndex])

  useEffect(() => {
    if (!secret?.myRole) return
    if (lastRoleMatchRef.current === snapshot.matchNo) return
    lastRoleMatchRef.current = snapshot.matchNo
    playImpRoleRevealSfx(secret.myRole === 'imposter')
  }, [secret?.myRole, snapshot.matchNo])

  useEffect(() => {
    if (snapshot.status !== 'vote_reveal') return
    const elimKey = `${snapshot.matchNo}:${snapshot.currentRound}:${snapshot.voteOutcome}:${snapshot.eliminatedUserId ?? 'none'}`
    if (lastElimKeyRef.current === elimKey) return
    lastElimKeyRef.current = elimKey
    if (snapshot.voteOutcome === 'eliminated') {
      playImpEliminationSfx(snapshot.eliminatedRole === 'imposter')
    }
  }, [
    snapshot.status,
    snapshot.matchNo,
    snapshot.currentRound,
    snapshot.voteOutcome,
    snapshot.eliminatedUserId,
    snapshot.eliminatedRole,
  ])

  useEffect(() => {
    setSelectedVoteId(null)
    setClueInput('')
    setFinalGuessInput('')
    setClueSentBanner(null)
    setVotingPeekTab('ballot')
  }, [snapshot.status, snapshot.currentRound, snapshot.matchNo])

  useEffect(() => {
    if (chatEndRef.current) {
      chatEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }, [snapshot.messages.length])

  const phaseInfo =
    PHASE_META[snapshot.status as keyof typeof PHASE_META] ?? {
      label: 'Live Round',
      hint: '',
    }

  const isMyClueTurn =
    snapshot.status === 'clue_round' &&
    snapshot.currentClueUserId === currentUserId &&
    !!me &&
    !me.isEliminated

  const cluesByRound = useMemo(() => {
    const map = new Map<number, typeof snapshot.clues>()
    for (const c of snapshot.clues) {
      const arr = map.get(c.roundNo) ?? []
      arr.push(c)
      map.set(c.roundNo, arr)
    }
    return Array.from(map.entries()).sort((a, b) => b[0] - a[0])
  }, [snapshot.clues])

  const voteCandidates = useMemo(
    () =>
      snapshot.players.filter(
        p =>
          p.userId !== currentUserId &&
          !p.isEliminated &&
          p.isActive &&
          p.connectionState !== 'disconnected',
      ),
    [snapshot.players, currentUserId],
  )

  const aliveCount = useMemo(
    () =>
      snapshot.players.filter(
        p => p.isActive && !p.isEliminated && p.connectionState !== 'disconnected',
      ).length,
    [snapshot.players],
  )
  const votedCount = useMemo(
    () => snapshot.players.filter(p => p.isActive && !p.isEliminated && p.hasVoted).length,
    [snapshot.players],
  )

  const handleToggleMute = () => {
    const next = !muted
    setMuted(next)
    setImpSfxMuted(next)
  }

  const handleClueSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const clean = clueInput.trim()
    if (!clean || busyAction) return
    gameHaptic('tap')
    playImpClueSendSfx()
    await onSubmitClue(clean)
    setClueSentBanner(clean)
    setClueInput('')
  }

  const handleChatSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const clean = chatInput.trim()
    if (!clean || busyAction) return
    await onSendChat(clean)
    setChatInput('')
  }

  const handleVote = async (target: ImpPlayer) => {
    if (busyAction || !me || me.isEliminated) return
    gameHaptic('capture')
    playImpVoteCastSfx()
    setSelectedVoteId(target.userId)
    await onSubmitVote(target.userId)
  }

  const handleFinalGuessSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const clean = finalGuessInput.trim()
    if (!clean || busyAction) return
    gameHaptic('capture')
    await onSubmitFinalGuess(clean)
    setFinalGuessInput('')
  }

  const eliminatedPlayer = snapshot.eliminatedUserId
    ? playerMap.get(snapshot.eliminatedUserId) ?? null
    : null
  const exposedFinalPlayer = snapshot.finalGuessUserId
    ? playerMap.get(snapshot.finalGuessUserId) ?? null
    : null

  const clueFeedSection = (
    <section className="imp-surface-panel imp-clues-panel" aria-label="Submitted clues">
      <div className="imp-panel-kicker-row">
        <span className="imp-panel-kicker">
          <Sparkles size={12} /> CLUE BOARD
        </span>
        <span className="imp-count-tag">{snapshot.clues.length} clues</span>
      </div>

      {cluesByRound.length === 0 ? (
        <div className="imp-empty-channel">
          <Radio size={18} aria-hidden="true" />
          <p className="imp-muted-note">
            Every player&apos;s one-phrase clue pops onto the stage here round by round.
          </p>
        </div>
      ) : (
        <div className="imp-clue-rounds">
          {cluesByRound.map(([roundNo, items]) => (
            <div key={roundNo} className="imp-clue-round-group">
              <div className="imp-clue-round-heading">
                <span>Round {roundNo}</span>
                <small>{items.length} clues</small>
              </div>
              <ul className="imp-clue-items">
                {items.map((c, idx) => {
                  const sender = playerMap.get(c.userId)
                  const isMine = c.userId === currentUserId
                  return (
                    <li key={c.id} className={`imp-clue-row imp-entry-pop ${isMine ? 'mine' : ''}`}>
                      <span className="imp-clue-seq">#{String(idx + 1).padStart(2, '0')}</span>
                      <ImposterAgentPortrait
                        userId={c.userId}
                        displayName={c.authorName}
                        avatarUrl={sender?.avatarUrl}
                        tone={isMine ? 'crew' : 'normal'}
                        className="xs"
                      />
                      <span className="imp-clue-author">
                        {c.authorName}
                        {isMine ? ' (You)' : ''}
                      </span>
                      <span className="imp-clue-pill">&ldquo;{c.clueText}&rdquo;</span>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  )

  const discussionFeedSection = (
    <section className="imp-surface-panel imp-chat-panel" aria-label="Table discussion">
      <div className="imp-panel-kicker-row">
        <span className="imp-panel-kicker">
          <MessageSquare size={12} /> INTERROGATION FEED
        </span>
        <span className="imp-count-tag">{snapshot.messages.length} msgs</span>
      </div>

      <div className="imp-chat-scroll">
        {snapshot.messages.length === 0 ? (
          <div className="imp-empty-channel">
            <MessageSquare size={18} aria-hidden="true" />
            <p className="imp-muted-note">
              Point out suspicious clues, defend yourself, and agree who gets voted off!
            </p>
          </div>
        ) : (
          snapshot.messages.map(m => {
            const isMine = m.userId === currentUserId
            if (m.kind === 'system') {
              return (
                <div key={m.id} className="imp-chat-system">
                  <span>{m.message}</span>
                </div>
              )
            }
            const sender = m.userId ? playerMap.get(m.userId) : undefined
            return (
              <div key={m.id} className={`imp-chat-msg-row imp-entry-pop ${isMine ? 'mine' : 'peer'}`}>
                {!isMine && (
                  <ImposterAgentPortrait
                    userId={m.userId ?? m.authorName}
                    displayName={m.authorName}
                    avatarUrl={sender?.avatarUrl}
                    tone="speaking"
                    className="xs"
                  />
                )}
                <div className={`imp-chat-bubble ${isMine ? 'mine' : 'peer'}`}>
                  {!isMine && <small className="imp-chat-sender">{m.authorName}</small>}
                  <p>{m.message}</p>
                </div>
              </div>
            )
          })
        )}
        <div ref={chatEndRef} />
      </div>

      {(snapshot.status === 'discussion' || snapshot.status === 'voting') && !me?.isEliminated && (
        <form className="imp-chat-form" onSubmit={handleChatSubmit}>
          <input
            type="text"
            maxLength={180}
            value={chatInput}
            onChange={e => setChatInput(e.target.value)}
            onFocus={e => e.currentTarget.scrollIntoView({ behavior: 'smooth', block: 'center' })}
            placeholder="Accuse a suspect or defend your clue…"
            disabled={!!busyAction}
            autoComplete="off"
          />
          <button
            type="submit"
            className="imp-arcade-btn primary games-small-btn"
            disabled={!chatInput.trim() || !!busyAction}
            aria-label="Send message"
          >
            <Send size={14} />
          </button>
        </form>
      )}
    </section>
  )

  const ballotPct = aliveCount > 0 ? Math.min(100, Math.round((votedCount / aliveCount) * 100)) : 0

  return (
    <div className={`imp-arena imp-phase-${snapshot.status}`}>
      <ImposterHeader
        mode="arena"
        roomCode={snapshot.code}
        phase={snapshot.status}
        roundNo={snapshot.currentRound}
        phaseTitle={phaseInfo.label}
        phaseHint={phaseInfo.hint}
        remainingMs={remainingMs}
        totalPhaseSec={totalPhaseSec}
        realtimeStatus={realtimeStatus}
        muted={muted}
        canClaimHost={snapshot.canClaimHost}
        isHost={isHost}
        busyClaimHost={busyAction === 'claim_host'}
        busyLeave={busyAction === 'leave'}
        confirmTwoTapLeave
        onToggleMute={handleToggleMute}
        onBackOrLeave={() => void onLeave()}
        onClaimHost={() => void onClaimHost()}
      />

      {/* PHASE 1: FULL-SCREEN FLIP CARD ROLE REVEAL */}
      {snapshot.status === 'role_reveal' && (
        <div className="imp-stage-fill imp-reveal-layout">
          <div className="imp-reveal-center">
            <ImposterRoleCard
              secret={secret}
              me={me}
              revealMode="cinematic"
              wordCategoryFallback={snapshot.wordCategory}
              categoryAllowedForImposter={
                snapshot.revealCategory || snapshot.mode === 'campus_chaos'
              }
            />
          </div>
          <ImposterRosterStrip
            players={snapshot.players}
            currentUserId={currentUserId}
            status={snapshot.status}
            currentClueUserId={snapshot.currentClueUserId}
            onlineUserIds={onlineUserIds}
          />
        </div>
      )}

      {/* PHASE 2: CLUE STAGE */}
      {snapshot.status === 'clue_round' && (
        <div className="imp-stage-fill imp-clue-stage">
          <ImposterRoleCard
            secret={secret}
            me={me}
            revealMode="compact"
            wordCategoryFallback={snapshot.wordCategory}
            categoryAllowedForImposter={
              snapshot.revealCategory || snapshot.mode === 'campus_chaos'
            }
          />

          <ImposterRosterStrip
            players={snapshot.players}
            currentUserId={currentUserId}
            status={snapshot.status}
            currentClueUserId={snapshot.currentClueUserId}
            onlineUserIds={onlineUserIds}
          />

          <div className="imp-clue-log-scroll">{clueFeedSection}</div>

          <section
            className={`imp-action-dock ${isMyClueTurn ? 'is-your-turn' : ''}`}
            aria-label="Clue transmission input"
          >
            {isMyClueTurn ? (
              <form className="imp-clue-form" onSubmit={handleClueSubmit}>
                <div className="imp-turn-header">
                  <span className="imp-turn-live-tag">YOUR TRANSMISSION</span>
                  <span className="imp-char-meter">{clueInput.trim().length}/40</span>
                </div>
                <div className="imp-input-row">
                  <input
                    id="imp-clue-input"
                    type="text"
                    maxLength={40}
                    value={clueInput}
                    onChange={e => setClueInput(e.target.value)}
                    onFocus={e =>
                      e.currentTarget.scrollIntoView({ behavior: 'smooth', block: 'center' })
                    }
                    placeholder={
                      secret?.myRole === 'imposter'
                        ? 'Blend in with 1–3 clue words…'
                        : 'Submit 1–3 clue words…'
                    }
                    disabled={!!busyAction}
                    autoComplete="off"
                  />
                  <button
                    type="submit"
                    className="imp-arcade-btn gold games-small-btn"
                    disabled={!clueInput.trim() || !!busyAction}
                  >
                    <Send size={15} />
                    <span>Send</span>
                  </button>
                </div>
              </form>
            ) : (
              <div className="imp-waiting-stage">
                <Clock size={16} className="imp-wait-icon" />
                <div className="imp-waiting-copy">
                  <strong>
                    Waiting on {currentTurnPlayer?.displayName ?? 'next player'}…
                  </strong>
                  <small>
                    {me?.hasSubmittedClue
                      ? clueSentBanner
                        ? `Your clue "${clueSentBanner}" is up on stage!`
                        : 'Your clue is locked in for this round.'
                      : 'Get your clue ready — you’re up soon!'}
                  </small>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* PHASE 3: HOT SEAT DISCUSSION */}
      {snapshot.status === 'discussion' && (
        <div className="imp-stage-fill imp-discussion-stage">
          <ImposterRoleCard
            secret={secret}
            me={me}
            revealMode="compact"
            wordCategoryFallback={snapshot.wordCategory}
            categoryAllowedForImposter={
              snapshot.revealCategory || snapshot.mode === 'campus_chaos'
            }
          />

          <ImposterRosterStrip
            players={snapshot.players}
            currentUserId={currentUserId}
            status={snapshot.status}
            currentClueUserId={snapshot.currentClueUserId}
            onlineUserIds={onlineUserIds}
          />

          <div className="imp-mobile-comms-tabs" role="tablist" aria-label="Chat and clues">
            <button
              type="button"
              role="tab"
              aria-selected={mobileCommsTab === 'chat'}
              className={`imp-comms-tab ${mobileCommsTab === 'chat' ? 'active' : ''}`}
              onClick={() => setMobileCommsTab('chat')}
            >
              <MessageSquare size={13} /> Interrogation ({snapshot.messages.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mobileCommsTab === 'clues'}
              className={`imp-comms-tab ${mobileCommsTab === 'clues' ? 'active' : ''}`}
              onClick={() => setMobileCommsTab('clues')}
            >
              <Sparkles size={13} /> Clue Board ({snapshot.clues.length})
            </button>
          </div>

          <div className={`imp-arena-lower-grid mobile-tab-${mobileCommsTab}`}>
            {clueFeedSection}
            {discussionFeedSection}
          </div>
        </div>
      )}

      {/* PHASE 4: CHARACTER BALLOT VOTING */}
      {snapshot.status === 'voting' && (
        <div className="imp-stage-fill imp-voting-stage">
          <ImposterRoleCard
            secret={secret}
            me={me}
            revealMode="compact"
            wordCategoryFallback={snapshot.wordCategory}
            categoryAllowedForImposter={
              snapshot.revealCategory || snapshot.mode === 'campus_chaos'
            }
          />

          <div className="imp-mobile-comms-tabs three-up" role="tablist" aria-label="Voting views">
            <button
              type="button"
              role="tab"
              aria-selected={votingPeekTab === 'ballot'}
              className={`imp-comms-tab ${votingPeekTab === 'ballot' ? 'active' : ''}`}
              onClick={() => setVotingPeekTab('ballot')}
            >
              <Vote size={13} /> Ballot ({votedCount}/{aliveCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={votingPeekTab === 'clues'}
              className={`imp-comms-tab ${votingPeekTab === 'clues' ? 'active' : ''}`}
              onClick={() => setVotingPeekTab('clues')}
            >
              <Sparkles size={13} /> Clues ({snapshot.clues.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={votingPeekTab === 'chat'}
              className={`imp-comms-tab ${votingPeekTab === 'chat' ? 'active' : ''}`}
              onClick={() => setVotingPeekTab('chat')}
            >
              <MessageSquare size={13} /> Chat ({snapshot.messages.length})
            </button>
          </div>

          <div className={`imp-voting-layout peek-${votingPeekTab}`}>
            <section className="imp-workspace-card voting" aria-label="Secret ballot voting">
              <div className="imp-panel-kicker-row">
                <span className="imp-panel-kicker danger">
                  <Vote size={13} /> PICK WHO TO EJECT
                </span>
                <span className="imp-count-tag">
                  {votedCount}/{aliveCount} voted
                </span>
              </div>

              <div className="imp-ballot-meter" aria-hidden="true">
                <div className="imp-ballot-meter-fill" style={{ width: `${ballotPct}%` }} />
              </div>

              {me?.isEliminated ? (
                <div className="imp-spectator-note">
                  <Skull size={15} /> You&apos;re out — watch the remaining cast vote!
                </div>
              ) : (
                <div className="imp-vote-grid">
                  {voteCandidates.map(target => {
                    const chosen = selectedVoteId === target.userId
                    const targetClues = cluesByPlayer.get(target.userId) ?? []
                    const latestClue = targetClues[targetClues.length - 1]
                    return (
                      <button
                        key={target.userId}
                        type="button"
                        className={`imp-vote-tile ${chosen ? 'selected' : ''}`}
                        disabled={!!busyAction}
                        onClick={() => void handleVote(target)}
                      >
                        <ImposterAgentPortrait
                          userId={target.userId}
                          displayName={target.displayName}
                          avatarUrl={target.avatarUrl}
                          tone={chosen ? 'imposter' : 'normal'}
                        />
                        <div className="imp-vote-copy">
                          <strong>{target.displayName}</strong>
                          <small className="imp-vote-clue-preview">
                            {latestClue ? `Clue: "${latestClue}"` : 'No clue this round'}
                          </small>
                        </div>
                        <span className={`imp-vote-stamp ${chosen ? 'chosen' : ''}`} aria-hidden="true">
                          {chosen ? (
                            <>
                              <Check size={13} /> VOTED
                            </>
                          ) : (
                            <>
                              <Lock size={12} /> VOTE
                            </>
                          )}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
            </section>

            <div
              className={`imp-arena-lower-grid mobile-tab-${
                votingPeekTab === 'clues' ? 'clues' : 'chat'
              }`}
            >
              {clueFeedSection}
              {discussionFeedSection}
            </div>
          </div>
        </div>
      )}

      {/* PHASE 5: DRAMATIC STAGE EJECTION */}
      {snapshot.status === 'vote_reveal' && (
        <div className="imp-stage-fill imp-tribunal-stage">
          <section className="imp-workspace-card reveal" aria-label="Vote outcome reveal">
            {snapshot.voteOutcome === 'eliminated' && snapshot.eliminatedUserId ? (
              <div
                className={`imp-tribunal-banner ${
                  snapshot.eliminatedRole === 'imposter' ? 'imposter-caught' : 'crew-voided'
                }`}
              >
                <ImposterSceneArtwork
                  scene={
                    snapshot.eliminatedRole === 'imposter' ? 'tribunal-caught' : 'tribunal-miss'
                  }
                />
                <div className="imp-tribunal-subject">
                  <ImposterAgentPortrait
                    userId={snapshot.eliminatedUserId}
                    displayName={eliminatedPlayer?.displayName ?? 'Player'}
                    avatarUrl={eliminatedPlayer?.avatarUrl}
                    tone={snapshot.eliminatedRole === 'imposter' ? 'imposter' : 'eliminated'}
                  />
                  <div>
                    <span className="imp-eject-pill">
                      {snapshot.eliminatedRole === 'imposter'
                        ? 'GOTCHA! IMPOSTER EJECTED'
                        : 'OOPS! INNOCENT CREWMATE'}
                    </span>
                    <h3>{eliminatedPlayer?.displayName ?? 'Player'} was voted out!</h3>
                    <p>
                      True Identity:{' '}
                      <strong>
                        {snapshot.eliminatedRole === 'imposter' ? 'IMPOSTER' : 'CREWMATE'}
                      </strong>
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="imp-tribunal-banner tie">
                <ImposterSceneArtwork scene="tribunal-tie" />
                <div>
                  <span className="imp-eject-pill tie">DEADLOCK</span>
                  <h3>
                    {snapshot.voteOutcome === 'tie_skip'
                      ? 'Vote Tied — No Elimination'
                      : 'No Valid Ballots Cast'}
                  </h3>
                  <p>Nobody leaves the stage this round!</p>
                </div>
              </div>
            )}

            {snapshot.voteTally.length > 0 && (
              <ul className="imp-tally-bars">
                {snapshot.voteTally.map(row => {
                  const maxVotes = Math.max(1, snapshot.voteTally[0]?.votes ?? 1)
                  const widthPct = Math.round((row.votes / maxVotes) * 100)
                  const rowPlayer = playerMap.get(row.targetUserId)
                  return (
                    <li key={row.targetUserId}>
                      <div className="imp-tally-label-row">
                        <span className="imp-tally-who">
                          <ImposterAgentPortrait
                            userId={row.targetUserId}
                            displayName={row.targetName}
                            avatarUrl={rowPlayer?.avatarUrl}
                            className="xs"
                          />
                          <span>{row.targetName}</span>
                        </span>
                        <strong>
                          {row.votes} vote{row.votes === 1 ? '' : 's'}
                        </strong>
                      </div>
                      <div className="imp-tally-track">
                        <div className="imp-tally-fill" style={{ width: `${widthPct}%` }} />
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          <div className="imp-tribunal-clues">{clueFeedSection}</div>
        </div>
      )}

      {/* PHASE 6: SUDDEN-DEATH FINAL WORD GUESS */}
      {snapshot.status === 'final_guess' && (
        <div className="imp-stage-fill imp-breach-stage">
          <section className="imp-workspace-card final-guess" aria-label="Final word guess">
            <div className="imp-breach-hero">
              <ImposterSceneArtwork scene="breach" />
              <span className="imp-panel-kicker danger">
                <ShieldAlert size={13} /> LAST-GASP BREACH OVERRIDE
              </span>
              <h3>
                {snapshot.finalGuessUserId === currentUserId
                  ? 'Vault Hijack Active'
                  : `${exposedFinalPlayer?.displayName ?? 'Imposter'} Caught — Final Guess!`}
              </h3>
              {(snapshot.revealCategory || snapshot.mode === 'campus_chaos') &&
                snapshot.wordCategory && (
                  <span className="imp-category-chip">
                    Category: {formatImpCategory(snapshot.wordCategory)}
                  </span>
                )}
            </div>

            {snapshot.finalGuessUserId === currentUserId ? (
              <form className="imp-clue-form imp-breach-form" onSubmit={handleFinalGuessSubmit}>
                <p className="imp-final-prompt">
                  You were exposed! Name the Crew&apos;s secret word before time runs out to steal
                  the win:
                </p>
                <div className="imp-input-row">
                  <input
                    type="text"
                    maxLength={60}
                    value={finalGuessInput}
                    onChange={e => setFinalGuessInput(e.target.value)}
                    onFocus={e =>
                      e.currentTarget.scrollIntoView({ behavior: 'smooth', block: 'center' })
                    }
                    placeholder="Type exact secret word…"
                    disabled={!!busyAction}
                    autoComplete="off"
                  />
                  <button
                    type="submit"
                    className="imp-arcade-btn coral games-small-btn"
                    disabled={!finalGuessInput.trim() || !!busyAction}
                  >
                    Steal Win!
                  </button>
                </div>
              </form>
            ) : (
              <div className="imp-waiting-stage">
                <Clock size={16} className="imp-wait-icon" />
                <span>
                  Exposed Imposter <strong>{exposedFinalPlayer?.displayName ?? 'Player'}</strong> has
                  one final attempt to guess the word…
                </span>
              </div>
            )}
          </section>

          <div className="imp-tribunal-clues">{clueFeedSection}</div>
        </div>
      )}
    </div>
  )
}
