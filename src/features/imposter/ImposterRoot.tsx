import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Flame,
  Globe,
  KeyRound,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Users,
  X,
} from 'lucide-react'
import { readAppPreferences } from '../../lib/appPreferences'
import { setGameBackGuard } from '../../platform/nativeNavigation'
import {
  formatImpRpcError,
  impClaimHost,
  impCreateRoom,
  impFindQuickMatch,
  impGetMySecret,
  impGetRoomSnapshot,
  impInviteFriends,
  impJoinRoom,
  impLeaveOrKick,
  impListInvitableFriends,
  impListMyInvites,
  impListPublicLobbies,
  impRematchRoom,
  impRespondInvite,
  impSendChat,
  impSetReady,
  impStartMatch,
  impSubmitClue,
  impSubmitFinalGuess,
  impSubmitVote,
  impTickRoom,
  impUpdateSettings,
} from './api/impApi'
import {
  clearOnlineImpRoomRef,
  clearPendingImpLaunch,
  readOnlineImpRoomRef,
  saveOnlineImpRoomRef,
  scrubImpLaunchHash,
  type StoredImpRoomRef,
} from './api/impLaunchStorage'
import { subscribeImpRoom, type ImpRealtimeStatus, type ImpRoomTransport } from './api/impRealtime'
import { isImpSfxMuted, playImpVictorySfx, setImpSfxMuted } from './audio/impSoundEngine'
import ImposterArena from './components/ImposterArena'
import ImposterHeader from './components/ImposterHeader'
import ImposterLobby from './components/ImposterLobby'
import ImposterResults from './components/ImposterResults'
import {
  ImposterCrewIllustration,
  ImposterEmptyLobbyIllustration,
  ImposterGameLogo,
  ImposterVillainIllustration,
  ImposterWorldBackground,
} from './components/ImposterAgentArtwork'
import { syncImpNativeFullscreenChrome } from './utils/impNativeChrome'
import type {
  ImpClueTimeSec,
  ImpDiscussionTimeSec,
  ImpGameMode,
  ImpInviteItem,
  ImpLaunchIntent,
  ImpMySecret,
  ImpPublicLobbyItem,
  ImpRoomSnapshot,
  ImpRoomVisibility,
  ImpVoteTimeSec,
} from './types'
import { isValidImpRoomCode, normalizeImpRoomCode, shouldAcceptImpSnapshot } from './utils/imposterRules'
import './imposter.css'

type Props = {
  hostIdentity: {
    id: string
    name: string
    username: string
    initials: string
    avatarUrl?: string | null
  } | null
  onlineEnabled: boolean
  pendingLaunch?: ImpLaunchIntent | null
  onConsumeLaunch?: () => void
  notify: (msg: string) => void
  onSharePost?: (body: string) => boolean
  onRefreshHubStats?: () => void
  onFullscreenChange?: (active: boolean) => void
  onExitToHub: () => void
}

const ACTIVE_SECRET_STATUSES = new Set([
  'role_reveal',
  'clue_round',
  'discussion',
  'voting',
  'vote_reveal',
  'final_guess',
])

export default function ImposterRoot({
  hostIdentity,
  onlineEnabled,
  pendingLaunch,
  onConsumeLaunch,
  notify,
  onSharePost,
  onRefreshHubStats,
  onFullscreenChange,
  onExitToHub,
}: Props) {
  const userId = hostIdentity?.id ?? ''
  const [snapshot, setSnapshot] = useState<ImpRoomSnapshot | null>(null)
  const [roomEnteredMatch, setRoomEnteredMatch] = useState(false)
  const [secret, setSecret] = useState<ImpMySecret | null>(null)
  const [onlineUserIds, setOnlineUserIds] = useState<Set<string>>(new Set())
  const [realtimeStatus, setRealtimeStatus] = useState<ImpRealtimeStatus>('connecting')
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [muted, setMuted] = useState<boolean>(isImpSfxMuted)
  const [joinCode, setJoinCode] = useState('')
  const [publicLobbies, setPublicLobbies] = useState<ImpPublicLobbyItem[]>([])
  const [invites, setInvites] = useState<ImpInviteItem[]>([])
  const [loadingHubLists, setLoadingHubLists] = useState(false)
  const [resumableRoom, setResumableRoom] = useState<StoredImpRoomRef | null>(() =>
    userId ? readOnlineImpRoomRef(userId) : null,
  )

  const [showCreateModal, setShowCreateModal] = useState(false)
  const [createVisibility, setCreateVisibility] = useState<ImpRoomVisibility>('private')
  const [createMode, setCreateMode] = useState<ImpGameMode>('classic')
  const [createImposters, setCreateImposters] = useState<number>(0)
  const [createRevealCategory, setCreateRevealCategory] = useState(true)
  const [createFinalGuess, setCreateFinalGuess] = useState(true)
  const [createClueSec, setCreateClueSec] = useState<ImpClueTimeSec>(35)
  const [createDiscussSec, setCreateDiscussSec] = useState<ImpDiscussionTimeSec>(60)
  const [createVoteSec, setCreateVoteSec] = useState<ImpVoteTimeSec>(30)

  const transportRef = useRef<ImpRoomTransport | null>(null)
  const lastSeqRef = useRef<number | null>(null)
  const secretFetchKeyRef = useRef<string | null>(null)
  const victoryPlayedKeyRef = useRef<string | null>(null)
  const handledLaunchAttemptRef = useRef<string | null>(null)
  const exitArmedUntilRef = useRef(0)

  const reduceMotion = readAppPreferences().reduceMotion

  const matchFullscreen = Boolean(
    snapshot && (roomEnteredMatch || snapshot.status !== 'lobby' || snapshot.matchNo > 1),
  )

  useEffect(() => {
    if (!snapshot) {
      if (roomEnteredMatch) setRoomEnteredMatch(false)
      return
    }
    if (snapshot.status !== 'lobby' || snapshot.matchNo > 1) {
      if (!roomEnteredMatch) setRoomEnteredMatch(true)
    }
  }, [snapshot, roomEnteredMatch])

  useEffect(() => {
    onFullscreenChange?.(matchFullscreen)
    void syncImpNativeFullscreenChrome(matchFullscreen)
  }, [matchFullscreen, onFullscreenChange])

  useEffect(() => {
    return () => {
      onFullscreenChange?.(false)
      void syncImpNativeFullscreenChrome(false)
    }
  }, [onFullscreenChange])

  const applyAuthoritativeSnapshot = useCallback((next: ImpRoomSnapshot) => {
    setSnapshot(prev => {
      if (prev && prev.id === next.id && !shouldAcceptImpSnapshot(prev.eventSeq, next)) {
        return prev
      }
      lastSeqRef.current = next.eventSeq
      return next
    })
  }, [])

  const loadHubLists = useCallback(async () => {
    if (!onlineEnabled || !userId) return
    setLoadingHubLists(true)
    try {
      const [lobbiesRes, invitesRes] = await Promise.all([
        impListPublicLobbies(),
        impListMyInvites(),
      ])
      setPublicLobbies(lobbiesRes)
      setInvites(invitesRes)
    } catch {
      /* non-fatal hub refresh */
    } finally {
      setLoadingHubLists(false)
    }
  }, [onlineEnabled, userId])

  useEffect(() => {
    if (!snapshot) {
      void loadHubLists()
    }
  }, [snapshot, loadHubLists])

  // Persist resumable active room ref & discard when expired/left
  useEffect(() => {
    if (!snapshot || !userId) return
    if (snapshot.status === 'expired') {
      clearOnlineImpRoomRef()
      setResumableRoom(null)
      return
    }
    saveOnlineImpRoomRef({
      userId,
      roomId: snapshot.id,
      code: snapshot.code,
    })
    setResumableRoom(null)
  }, [snapshot, userId])

  // Fetch player's own role / word ONLY during active match phases; wipe immediately outside match
  useEffect(() => {
    if (!snapshot || !ACTIVE_SECRET_STATUSES.has(snapshot.status)) {
      secretFetchKeyRef.current = null
      setSecret(null)
      return
    }
    const key = `${snapshot.id}:${snapshot.matchNo}`
    if (secretFetchKeyRef.current === key) return
    secretFetchKeyRef.current = key

    let cancelled = false
    impGetMySecret(snapshot.id)
      .then(res => {
        if (cancelled) return
        setSecret(res)
      })
      .catch(err => {
        if (cancelled) return
        secretFetchKeyRef.current = null
        notify(formatImpRpcError(err))
      })

    return () => {
      cancelled = true
    }
  }, [snapshot?.id, snapshot?.status, snapshot?.matchNo, notify])

  // Play victory sound & refresh CAMPUS XP stats once when match reaches results
  useEffect(() => {
    if (!snapshot || snapshot.status !== 'results') return
    const key = `${snapshot.id}:${snapshot.matchNo}`
    if (victoryPlayedKeyRef.current === key) return
    victoryPlayedKeyRef.current = key

    const me = snapshot.players.find(p => p.userId === userId)
    const iWon =
      snapshot.winnerSide === 'crew'
        ? me?.revealedRole === 'crew'
        : snapshot.winnerSide === 'imposters'
        ? me?.revealedRole === 'imposter'
        : false
    playImpVictorySfx(iWon)
    onRefreshHubStats?.()
  }, [snapshot, userId, onRefreshHubStats])

  // Realtime subscription to active room
  useEffect(() => {
    if (!snapshot?.id || !userId) {
      transportRef.current?.dispose()
      transportRef.current = null
      return
    }

    const transport = subscribeImpRoom({
      roomId: snapshot.id,
      userId,
      initialEventSeq: lastSeqRef.current,
      onSnapshot: applyAuthoritativeSnapshot,
      onPresenceChange: ids => setOnlineUserIds(new Set(ids)),
      onStatusChange: status => setRealtimeStatus(status),
      onMembershipLost: reason => {
        clearOnlineImpRoomRef()
        setSnapshot(null)
        setSecret(null)
        lastSeqRef.current = null
        setOnlineUserIds(new Set())
        notify(reason || 'Removed from Imposter room.')
      },
    })
    transportRef.current = transport

    return () => {
      transport.dispose()
      if (transportRef.current === transport) {
        transportRef.current = null
      }
    }
  }, [snapshot?.id, userId, applyAuthoritativeSnapshot, notify])

  // Consume deep links (#game/imp/CODE or #game/imp-invite/UUID)
  useEffect(() => {
    if (!pendingLaunch || !onlineEnabled || !userId) return
    if (handledLaunchAttemptRef.current === pendingLaunch.attemptId) return
    handledLaunchAttemptRef.current = pendingLaunch.attemptId

    const consume = async () => {
      setBusyAction('deep_link')
      try {
        const room =
          pendingLaunch.kind === 'room_code'
            ? await impJoinRoom({ code: pendingLaunch.code })
            : await impRespondInvite(pendingLaunch.inviteId, true)
        if (room) {
          applyAuthoritativeSnapshot(room)
        }
      } catch (err) {
        notify(formatImpRpcError(err))
      } finally {
        clearPendingImpLaunch()
        scrubImpLaunchHash()
        onConsumeLaunch?.()
        setBusyAction(null)
      }
    }
    void consume()
  }, [pendingLaunch, onlineEnabled, userId, applyAuthoritativeSnapshot, notify, onConsumeLaunch])

  // Android Hardware Back guard
  useEffect(() => {
    setGameBackGuard(() => {
      if (showCreateModal) {
        setShowCreateModal(false)
        return true
      }
      if (!snapshot) {
        onExitToHub()
        return true
      }
      if (snapshot.status === 'lobby' || snapshot.status === 'results') {
        void (async () => {
          try {
            await impLeaveOrKick(snapshot.id)
          } catch {
            /* ignore */
          }
          clearOnlineImpRoomRef()
          setSnapshot(null)
          setSecret(null)
        })()
        return true
      }
      const now = Date.now()
      if (now < exitArmedUntilRef.current) {
        exitArmedUntilRef.current = 0
        void (async () => {
          try {
            await impLeaveOrKick(snapshot.id)
          } catch {
            /* ignore */
          }
          clearOnlineImpRoomRef()
          setSnapshot(null)
          setSecret(null)
        })()
        return true
      }
      exitArmedUntilRef.current = now + 2200
      notify('Press Back again to leave the match.')
      return true
    })
    return () => setGameBackGuard(null)
  }, [showCreateModal, snapshot, notify, onExitToHub])

  const runAction = async (key: string, task: () => Promise<void>) => {
    if (busyAction) return
    setBusyAction(key)
    try {
      await task()
    } catch (err) {
      notify(formatImpRpcError(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleCreateRoom = async (e: FormEvent) => {
    e.preventDefault()
    await runAction('create', async () => {
      const room = await impCreateRoom({
        visibility: createVisibility,
        mode: createMode,
        imposterCountSetting: createImposters,
        revealCategory: createRevealCategory,
        finalGuessEnabled: createFinalGuess,
        clueTimeSec: createClueSec,
        discussionTimeSec: createDiscussSec,
        voteTimeSec: createVoteSec,
      })
      setShowCreateModal(false)
      applyAuthoritativeSnapshot(room)
    })
  }

  const handleQuickMatch = async (mode: ImpGameMode) => {
    await runAction(`quick_${mode}`, async () => {
      const room = await impFindQuickMatch(mode)
      applyAuthoritativeSnapshot(room)
      transportRef.current?.sendSyncPulse(room.eventSeq)
    })
  }

  const handleJoinByCode = async (e: FormEvent) => {
    e.preventDefault()
    const clean = normalizeImpRoomCode(joinCode)
    if (!isValidImpRoomCode(clean)) {
      notify('Enter a valid 7-character room code.')
      return
    }
    await runAction('join_code', async () => {
      const room = await impJoinRoom({ code: clean })
      setJoinCode('')
      applyAuthoritativeSnapshot(room)
      transportRef.current?.sendSyncPulse(room.eventSeq)
    })
  }

  const handleJoinPublic = async (roomId: string) => {
    await runAction(`join_${roomId}`, async () => {
      const room = await impJoinRoom({ roomId })
      applyAuthoritativeSnapshot(room)
      transportRef.current?.sendSyncPulse(room.eventSeq)
    })
  }

  const handleResumeRoom = async () => {
    if (!resumableRoom) return
    await runAction('resume', async () => {
      try {
        const room = await impGetRoomSnapshot(resumableRoom.roomId)
        applyAuthoritativeSnapshot(room)
      } catch {
        const rejoined = await impJoinRoom({ code: resumableRoom.code })
        applyAuthoritativeSnapshot(rejoined)
      }
    })
  }

  const handleRespondInvite = async (inviteId: string, accept: boolean) => {
    await runAction(`inv_${inviteId}`, async () => {
      const room = await impRespondInvite(inviteId, accept)
      setInvites(prev => prev.filter(i => i.inviteId !== inviteId))
      if (accept && room) {
        applyAuthoritativeSnapshot(room)
        transportRef.current?.sendSyncPulse(room.eventSeq)
      }
    })
  }

  const handleLeaveOrKick = async (targetUserId?: string) => {
    if (!snapshot) return
    await runAction(targetUserId ? `kick_${targetUserId}` : 'leave', async () => {
      await impLeaveOrKick(snapshot.id, targetUserId)
      if (!targetUserId || targetUserId === userId) {
        clearOnlineImpRoomRef()
        setSnapshot(null)
        setSecret(null)
        lastSeqRef.current = null
        setOnlineUserIds(new Set())
      } else {
        const fresh = await impGetRoomSnapshot(snapshot.id)
        applyAuthoritativeSnapshot(fresh)
        transportRef.current?.sendSyncPulse(fresh.eventSeq)
      }
    })
  }

  const toggleMute = () => {
    const next = !muted
    setMuted(next)
    setImpSfxMuted(next)
  }

  if (snapshot) {
    const inActiveMatch =
      snapshot.status !== 'lobby' && snapshot.status !== 'results' && snapshot.status !== 'expired'
    return (
      <div
        className={`imp-root imp-immersive ${matchFullscreen ? 'imp-fullscreen-stage' : ''} ${
          reduceMotion ? 'reduce-motion' : ''
        }`}
      >
        <ImposterWorldBackground />
        {!inActiveMatch && (
          <ImposterHeader
            mode={snapshot.status === 'lobby' ? 'lobby' : 'results'}
            roomCode={snapshot.code}
            realtimeStatus={realtimeStatus}
            muted={muted}
            busyLeave={busyAction === 'leave'}
            onToggleMute={toggleMute}
            onBackOrLeave={() => void handleLeaveOrKick()}
          />
        )}

        {snapshot.status === 'lobby' && (
          <ImposterLobby
            snapshot={snapshot}
            currentUserId={userId}
            onlineUserIds={onlineUserIds}
            busyAction={busyAction}
            notify={notify}
            onToggleReady={async nextReady => {
              await runAction('ready', async () => {
                const updated = await impSetReady(snapshot.id, nextReady)
                applyAuthoritativeSnapshot(updated)
                transportRef.current?.sendSyncPulse(updated.eventSeq)
              })
            }}
            onUpdateSettings={async patch => {
              await runAction('settings', async () => {
                const updated = await impUpdateSettings(snapshot.id, patch)
                applyAuthoritativeSnapshot(updated)
                transportRef.current?.sendSyncPulse(updated.eventSeq)
              })
            }}
            onStartMatch={async () => {
              await runAction('start', async () => {
                const updated = await impStartMatch(snapshot.id)
                applyAuthoritativeSnapshot(updated)
                transportRef.current?.sendSyncPulse(updated.eventSeq)
              })
            }}
            onLeaveOrKick={handleLeaveOrKick}
            onClaimHost={async () => {
              await runAction('claim_host', async () => {
                const updated = await impClaimHost(snapshot.id)
                applyAuthoritativeSnapshot(updated)
                transportRef.current?.sendSyncPulse(updated.eventSeq)
              })
            }}
            onLoadFriends={() => impListInvitableFriends(snapshot.id)}
            onSendInvites={async friendIds => {
              await runAction('send_invites', async () => {
                const count = await impInviteFriends(snapshot.id, friendIds)
                notify(`Invited ${count} friend${count === 1 ? '' : 's'}!`)
              })
            }}
            onSharePost={onSharePost}
          />
        )}

        {inActiveMatch && (
          <ImposterArena
            snapshot={snapshot}
            secret={secret}
            currentUserId={userId}
            onlineUserIds={onlineUserIds}
            realtimeStatus={realtimeStatus}
            busyAction={busyAction}
            notify={notify}
            onSubmitClue={async clue => {
              await runAction('clue', async () => {
                const updated = await impSubmitClue(snapshot.id, clue)
                applyAuthoritativeSnapshot(updated)
                transportRef.current?.sendSyncPulse(updated.eventSeq)
              })
            }}
            onSendChat={async message => {
              await runAction('chat', async () => {
                const updated = await impSendChat(snapshot.id, message)
                applyAuthoritativeSnapshot(updated)
                transportRef.current?.sendSyncPulse(updated.eventSeq)
              })
            }}
            onSubmitVote={async targetUserId => {
              await runAction('vote', async () => {
                const updated = await impSubmitVote(snapshot.id, targetUserId)
                applyAuthoritativeSnapshot(updated)
                transportRef.current?.sendSyncPulse(updated.eventSeq)
              })
            }}
            onSubmitFinalGuess={async wordGuess => {
              await runAction('final_guess', async () => {
                const updated = await impSubmitFinalGuess(snapshot.id, wordGuess)
                applyAuthoritativeSnapshot(updated)
                transportRef.current?.sendSyncPulse(updated.eventSeq)
              })
            }}
            onClaimHost={async () => {
              await runAction('claim_host', async () => {
                const updated = await impClaimHost(snapshot.id)
                applyAuthoritativeSnapshot(updated)
                transportRef.current?.sendSyncPulse(updated.eventSeq)
              })
            }}
            onLeave={async () => {
              await handleLeaveOrKick()
            }}
            onForceTick={async () => {
              if (transportRef.current) {
                await transportRef.current.forceTick()
                return
              }
              const updated = await impTickRoom(snapshot.id)
              applyAuthoritativeSnapshot(updated)
            }}
          />
        )}

        {(snapshot.status === 'results' || snapshot.status === 'expired') && (
          <ImposterResults
            snapshot={snapshot}
            currentUserId={userId}
            busyAction={busyAction}
            onRematch={async () => {
              await runAction('rematch', async () => {
                const updated = await impRematchRoom(snapshot.id)
                applyAuthoritativeSnapshot(updated)
                transportRef.current?.sendSyncPulse(updated.eventSeq)
              })
            }}
            onExit={() => void handleLeaveOrKick()}
            onSharePost={onSharePost}
          />
        )}
      </div>
    )
  }

  return (
    <div className={`imp-root imp-hub-stage ${reduceMotion ? 'reduce-motion' : ''}`}>
      <ImposterWorldBackground />
      <ImposterHeader
        mode="hub"
        muted={muted}
        onToggleMute={toggleMute}
        onBackOrLeave={onExitToHub}
      />

      <section className="imp-hero-card">
        <div className="imp-hero-emblem-row">
          <ImposterGameLogo />
          <span className="imp-hero-badge">4–10 PLAYERS · PARTY DEDUCTION</span>
        </div>

        <div className="imp-hero-showdown" aria-hidden="true">
          <div className="imp-showdown-side crew">
            <ImposterCrewIllustration />
            <span>FIND THE FAKE</span>
          </div>
          <span className="imp-showdown-vs">VS</span>
          <div className="imp-showdown-side imp">
            <ImposterVillainIllustration />
            <span>BLUFF &amp; SURVIVE</span>
          </div>
        </div>

        <p className="imp-hero-sub">
          Everyone gets the same secret campus word — except the Imposter! Drop clever 1-phrase clues, roast shaky alibis, and vote the bluff off stage.
        </p>

        {!onlineEnabled || !userId ? (
          <div className="imp-offline-note">
            Sign in with an online CAMPUS connection to join multiplayer Imposter tables.
          </div>
        ) : (
          <div className="imp-hero-actions">
            <button
              type="button"
              className="imp-arcade-btn primary imp-play-main"
              disabled={!!busyAction}
              onClick={() => void handleQuickMatch('quick_match')}
            >
              <Play size={17} /> {busyAction === 'quick_quick_match' ? 'Finding Party…' : 'Play Quick Match'}
            </button>
            <button
              type="button"
              className="imp-arcade-btn coral"
              disabled={!!busyAction}
              onClick={() => void handleQuickMatch('campus_chaos')}
            >
              <Flame size={16} /> {busyAction === 'quick_campus_chaos' ? 'Joining…' : 'Campus Chaos'}
            </button>
            <button
              type="button"
              className="imp-arcade-btn slate"
              disabled={!!busyAction}
              onClick={() => setShowCreateModal(true)}
            >
              <Plus size={16} /> Host Party Room
            </button>
          </div>
        )}
      </section>

      {resumableRoom && onlineEnabled && userId && (
        <section className="imp-resume-card">
          <div>
            <span className="imp-panel-kicker teal">ACTIVE MISSION IN PROGRESS</span>
            <h3>Room {resumableRoom.code}</h3>
            <p>Reconnect directly into your table.</p>
          </div>
          <div className="imp-resume-actions">
            <button
              type="button"
              className="games-cta-primary games-small-btn"
              disabled={busyAction === 'resume'}
              onClick={() => void handleResumeRoom()}
            >
              Rejoin Table
            </button>
            <button
              type="button"
              className="imp-icon-btn"
              onClick={() => {
                clearOnlineImpRoomRef()
                setResumableRoom(null)
              }}
              aria-label="Dismiss saved room"
            >
              <X size={16} />
            </button>
          </div>
        </section>
      )}

      {onlineEnabled && userId && (
        <>
          <section className="imp-surface-panel imp-join-card">
            <form className="imp-join-form" onSubmit={handleJoinByCode}>
              <label htmlFor="imp-code-input" className="imp-panel-kicker">
                <KeyRound size={13} /> ENTER PRIVATE ACCESS CODE
              </label>
              <div className="imp-input-row">
                <input
                  id="imp-code-input"
                  type="text"
                  maxLength={7}
                  value={joinCode}
                  onChange={e => setJoinCode(normalizeImpRoomCode(e.target.value))}
                  placeholder="7-CHAR CODE"
                  autoCapitalize="characters"
                  autoComplete="off"
                />
                <button
                  type="submit"
                  className="games-cta-primary games-small-btn"
                  disabled={!isValidImpRoomCode(joinCode) || !!busyAction}
                >
                  Join
                </button>
              </div>
            </form>
          </section>

          {invites.length > 0 && (
            <section className="imp-surface-panel imp-invites-card">
              <div className="imp-panel-kicker-row">
                <span className="imp-panel-kicker">
                  <Sparkles size={13} /> INCOMING INVITES ({invites.length})
                </span>
              </div>
              <ul className="imp-hub-list">
                {invites.map(inv => (
                  <li key={inv.inviteId}>
                    <div>
                      <strong>{inv.inviterName}</strong>
                      <small>
                        {inv.mode === 'campus_chaos' ? 'Campus Chaos' : 'Classic'} · {inv.playerCount}/
                        {inv.maxPlayers} players
                      </small>
                    </div>
                    <div className="imp-inline-btns">
                      <button
                        type="button"
                        className="games-cta-primary games-xs-btn"
                        disabled={!!busyAction}
                        onClick={() => void handleRespondInvite(inv.inviteId, true)}
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        className="games-cta-secondary games-xs-btn"
                        disabled={!!busyAction}
                        onClick={() => void handleRespondInvite(inv.inviteId, false)}
                      >
                        Decline
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="imp-surface-panel imp-public-card">
            <div className="imp-public-head">
              <div className="imp-panel-kicker">
                <Globe size={13} /> LIVE PUBLIC TABLES ({publicLobbies.length})
              </div>
              <button
                type="button"
                className="imp-icon-btn"
                onClick={() => void loadHubLists()}
                disabled={loadingHubLists}
                aria-label="Refresh public tables"
              >
                <RefreshCw size={15} className={loadingHubLists ? 'spin' : ''} />
              </button>
            </div>

            {publicLobbies.length === 0 ? (
              <div className="imp-empty-channel">
                <ImposterEmptyLobbyIllustration />
                <p className="imp-muted-note">
                  No open party rooms yet. Tap Play Quick Match or Host Party Room to launch the first table!
                </p>
              </div>
            ) : (
              <ul className="imp-hub-list">
                {publicLobbies.map(lobby => (
                  <li key={lobby.roomId}>
                    <div>
                      <strong>{lobby.hostDisplayName}&apos;s Table</strong>
                      <small>
                        {lobby.mode === 'campus_chaos' ? 'Campus Chaos' : 'Classic'} · {lobby.playerCount}/
                        {lobby.maxPlayers} players
                      </small>
                    </div>
                    <button
                      type="button"
                      className="games-cta-secondary games-xs-btn"
                      disabled={!!busyAction}
                      onClick={() => void handleJoinPublic(lobby.roomId)}
                    >
                      Join
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      <section className="imp-hub-how" aria-label="Mission rules overview">
        <div className="imp-how-step">
          <span>01</span>
          <div>
            <b>Inspect Dossier</b>
            <small>Crewmates see the secret campus word; Imposters blend in blind.</small>
          </div>
        </div>
        <div className="imp-how-step">
          <span>02</span>
          <div>
            <b>Transmit Clue</b>
            <small>Give one sharp phrase per turn — sound loyal without leaking it.</small>
          </div>
        </div>
        <div className="imp-how-step">
          <span>03</span>
          <div>
            <b>Seal Ballot</b>
            <small>Interrogate suspicious clues and vote the bluff out before parity.</small>
          </div>
        </div>
      </section>

      {showCreateModal && (
        <div className="imp-modal-backdrop" role="dialog" aria-modal="true" aria-label="Create Imposter Table">
          <form className="imp-modal-card" onSubmit={handleCreateRoom}>
            <div className="imp-modal-head">
              <h3>Create Imposter Table</h3>
              <button
                type="button"
                className="imp-icon-btn"
                onClick={() => setShowCreateModal(false)}
                aria-label="Close create dialog"
              >
                <X size={16} />
              </button>
            </div>

            <div className="imp-field-group">
              <label>Game Mode</label>
              <div className="imp-chip-row">
                <button
                  type="button"
                  className={`imp-chip ${createMode === 'classic' ? 'active' : ''}`}
                  onClick={() => setCreateMode('classic')}
                >
                  Classic
                </button>
                <button
                  type="button"
                  className={`imp-chip ${createMode === 'campus_chaos' ? 'active' : ''}`}
                  onClick={() => setCreateMode('campus_chaos')}
                >
                  Campus Chaos
                </button>
                <button
                  type="button"
                  className={`imp-chip ${createMode === 'quick_match' ? 'active' : ''}`}
                  onClick={() => {
                    setCreateMode('quick_match')
                    setCreateVisibility('public')
                  }}
                >
                  Quick Match
                </button>
              </div>
            </div>

            <div className="imp-field-group">
              <label>Visibility</label>
              <div className="imp-chip-row">
                <button
                  type="button"
                  className={`imp-chip ${createVisibility === 'public' ? 'active' : ''}`}
                  onClick={() => setCreateVisibility('public')}
                >
                  <Globe size={13} /> Public
                </button>
                <button
                  type="button"
                  className={`imp-chip ${createVisibility === 'friends' ? 'active' : ''}`}
                  onClick={() => setCreateVisibility('friends')}
                >
                  <Users size={13} /> Friends
                </button>
                <button
                  type="button"
                  className={`imp-chip ${createVisibility === 'private' ? 'active' : ''}`}
                  onClick={() => setCreateVisibility('private')}
                >
                  <Lock size={13} /> Private Code
                </button>
              </div>
            </div>

            <div className="imp-field-group">
              <label>Imposter Count</label>
              <div className="imp-chip-row">
                <button
                  type="button"
                  className={`imp-chip ${createImposters === 0 ? 'active' : ''}`}
                  onClick={() => setCreateImposters(0)}
                >
                  Auto (1 at 4-6p · 2 at 7-10p)
                </button>
                <button
                  type="button"
                  className={`imp-chip ${createImposters === 1 ? 'active' : ''}`}
                  onClick={() => setCreateImposters(1)}
                >
                  Always 1 Imposter
                </button>
              </div>
            </div>

            <div className="imp-field-row">
              <label className="imp-check-label">
                <input
                  type="checkbox"
                  checked={createRevealCategory}
                  onChange={e => setCreateRevealCategory(e.target.checked)}
                />
                Show word category to Imposter
              </label>
              <label className="imp-check-label">
                <input
                  type="checkbox"
                  checked={createFinalGuess}
                  onChange={e => setCreateFinalGuess(e.target.checked)}
                />
                Allow last-Imposter final word guess
              </label>
            </div>

            <div className="imp-timers-row">
              <label>
                <span>Clue Time</span>
                <select
                  value={createClueSec}
                  onChange={e => setCreateClueSec(Number(e.target.value) as ImpClueTimeSec)}
                >
                  <option value={25}>25s</option>
                  <option value={35}>35s</option>
                  <option value={45}>45s</option>
                </select>
              </label>
              <label>
                <span>Discussion</span>
                <select
                  value={createDiscussSec}
                  onChange={e => setCreateDiscussSec(Number(e.target.value) as ImpDiscussionTimeSec)}
                >
                  <option value={30}>30s</option>
                  <option value={45}>45s</option>
                  <option value={60}>60s</option>
                  <option value={90}>90s</option>
                </select>
              </label>
              <label>
                <span>Voting</span>
                <select
                  value={createVoteSec}
                  onChange={e => setCreateVoteSec(Number(e.target.value) as ImpVoteTimeSec)}
                >
                  <option value={20}>20s</option>
                  <option value={30}>30s</option>
                  <option value={45}>45s</option>
                </select>
              </label>
            </div>

            <div className="imp-modal-actions">
              <button
                type="button"
                className="games-cta-secondary"
                onClick={() => setShowCreateModal(false)}
              >
                Cancel
              </button>
              <button type="submit" className="games-cta-primary" disabled={busyAction === 'create'}>
                {busyAction === 'create' ? 'Opening…' : 'Open Table'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
