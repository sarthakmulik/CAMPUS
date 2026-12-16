import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  ArrowLeft, Brush, Globe, KeyRound, Lock, Palette, Play, Plus, RefreshCw, Sparkles, Users, Volume2, VolumeX,
} from 'lucide-react'
import { setGameBackGuard } from '../../platform/nativeNavigation'
import { readAppPreferences } from '../../lib/appPreferences'
import {
  clearOnlineSkRoomRef,
  clearPendingSkLaunch,
  readOnlineSkRoomRef,
  saveOnlineSkRoomRef,
  scrubSkLaunchHash,
} from './api/skLaunchStorage'
import {
  formatSkRpcError,
  skClaimHost,
  skCreateRoom,
  skFindPublicRoom,
  skGetMySecretWord,
  skGetRoomSnapshot,
  skInviteFriends,
  skJoinRoom,
  skLeaveOrKick,
  skListFriendLobbies,
  skListInvitableFriends,
  skListMyInvites,
  skListPublicLobbies,
  skRematchRoom,
  skRespondInvite,
  skSetReady,
  skStartMatch,
  skSubmitGuess,
  skTickRoom,
  skUpdateSettings,
} from './api/skApi'
import { subscribeSkRoom, type SkRealtimeStatus, type SkRoomTransport } from './api/skRealtime'
import { isSkSfxMuted, playSkVictorySfx, setSkSfxMuted } from './audio/skSoundEngine'
import type { SkribblCanvasHandle } from './components/SkribblCanvas'
import SkribblArena from './components/SkribblArena'
import SkribblLobby from './components/SkribblLobby'
import SkribblPractice from './components/SkribblPractice'
import SkribblSummary from './components/SkribblSummary'
import type {
  SkDifficulty,
  SkDrawTimeSec,
  SkInviteItem,
  SkLaunchIntent,
  SkPublicLobbyItem,
  SkRoomSnapshot,
  SkRoomVisibility,
} from './types'
import { isValidSkRoomCode, normalizeSkRoomCode } from './utils/skDrawProtocol'
import './skribbl.css'

type Props = {
  hostIdentity: {
    id: string
    name: string
    username: string
    initials: string
    avatarUrl?: string | null
  } | null
  onlineEnabled: boolean
  pendingLaunch?: SkLaunchIntent | null
  onConsumeLaunch?: () => void
  notify: (msg: string) => void
  onSharePost?: (body: string) => boolean
  onRefreshHubStats?: () => void
  onExitToHub: () => void
}

export default function SkribblRoot({
  hostIdentity,
  onlineEnabled,
  pendingLaunch,
  onConsumeLaunch,
  notify,
  onSharePost,
  onRefreshHubStats,
  onExitToHub,
}: Props) {
  const userId = hostIdentity?.id ?? ''
  const [practiceOpen, setPracticeOpen] = useState(false)
  const [snapshot, setSnapshot] = useState<SkRoomSnapshot | null>(null)
  const [secretWord, setSecretWord] = useState<string | null>(null)
  const [onlineUserIds, setOnlineUserIds] = useState<Set<string>>(new Set())
  const [realtimeStatus, setRealtimeStatus] = useState<SkRealtimeStatus>('connecting')
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [muted, setMuted] = useState<boolean>(isSkSfxMuted)
  const [joinCode, setJoinCode] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [createVisibility, setCreateVisibility] = useState<SkRoomVisibility>('private')
  const [createRounds, setCreateRounds] = useState(3)
  const [createDrawTime, setCreateDrawTime] = useState<SkDrawTimeSec>(75)
  const [createDifficulty, setCreateDifficulty] = useState<SkDifficulty>('mixed')
  const [publicLobbies, setPublicLobbies] = useState<SkPublicLobbyItem[]>([])
  const [friendLobbies, setFriendLobbies] = useState<SkPublicLobbyItem[]>([])
  const [myInvites, setMyInvites] = useState<SkInviteItem[]>([])
  const [loadingDiscovery, setLoadingDiscovery] = useState(false)
  const [resumeRoomRef, setResumeRoomRef] = useState(() =>
    userId ? readOnlineSkRoomRef(userId) : null,
  )

  const reducedMotion =
    typeof document !== 'undefined' &&
    (readAppPreferences().reduceMotion ||
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches))

  const canvasHandleRef = useRef<SkribblCanvasHandle | null>(null)
  const transportRef = useRef<SkRoomTransport | null>(null)
  const snapshotRef = useRef<SkRoomSnapshot | null>(null)
  snapshotRef.current = snapshot
  const handledLaunchRef = useRef<string | null>(null)
  const lastFinishedKeyRef = useRef<string>('')
  const lastFetchedSecretTurnRef = useRef<string>('')

  const toggleMute = () => {
    const next = setSkSfxMuted(!muted)
    setMuted(next)
  }

  const loadDiscovery = useCallback(async () => {
    if (!onlineEnabled || !userId) return
    setLoadingDiscovery(true)
    try {
      const [pubs, friends, invs] = await Promise.all([
        skListPublicLobbies(),
        skListFriendLobbies(),
        skListMyInvites(),
      ])
      setPublicLobbies(pubs)
      setFriendLobbies(friends)
      setMyInvites(invs)
    } catch {
      /* transient error ignored silently on hub discovery */
    } finally {
      setLoadingDiscovery(false)
    }
  }, [onlineEnabled, userId])

  useEffect(() => {
    if (!snapshot && !practiceOpen) {
      void loadDiscovery()
    }
  }, [snapshot, practiceOpen, loadDiscovery])

  // Deep link `#game/sk/CODE` or `#game/sk-invite/UUID` handling
  useEffect(() => {
    if (!pendingLaunch || !onlineEnabled || !userId) return
    if (handledLaunchRef.current === pendingLaunch.attemptId) return
    handledLaunchRef.current = pendingLaunch.attemptId

    void (async () => {
      try {
        const joined =
          pendingLaunch.kind === 'room_code'
            ? await skJoinRoom({ code: pendingLaunch.code })
            : await skRespondInvite(pendingLaunch.inviteId, true)
        if (joined) {
          setSnapshot(joined)
          saveOnlineSkRoomRef({ userId, roomId: joined.id, code: joined.code })
        }
      } catch (err) {
        notify(formatSkRpcError(err))
      } finally {
        clearPendingSkLaunch()
        scrubSkLaunchHash()
        onConsumeLaunch?.()
      }
    })()
  }, [pendingLaunch, onlineEnabled, userId, notify, onConsumeLaunch])

  // Realtime room subscription scoped to active joined roomId
  useEffect(() => {
    const roomId = snapshot?.id
    if (!roomId || !userId || !onlineEnabled) return

    const ctrl = subscribeSkRoom({
      roomId,
      userId,
      initialEventSeq: snapshotRef.current?.eventSeq ?? null,
      getAuthorityContext: () => ({
        artistId: snapshotRef.current?.currentArtistId ?? null,
        turnIndex: snapshotRef.current?.currentTurnIndex ?? -1,
        status: snapshotRef.current?.status ?? 'lobby',
      }),
      getArtistStrokesForSync: () => canvasHandleRef.current?.exportStrokes() ?? [],
      onSnapshot: nextSnap => {
        setSnapshot(nextSnap)
        if (nextSnap.status === 'expired') {
          clearOnlineSkRoomRef()
          setResumeRoomRef(null)
        }
      },
      onDrawPacket: pkt => {
        canvasHandleRef.current?.applyRemotePacket(pkt)
      },
      onPresenceChange: ids => setOnlineUserIds(ids),
      onStatusChange: st => setRealtimeStatus(st),
      onMembershipLost: reason => {
        notify(reason)
        clearOnlineSkRoomRef()
        setResumeRoomRef(null)
        setSnapshot(null)
      },
    })
    transportRef.current = ctrl

    return () => {
      ctrl.dispose()
      if (transportRef.current === ctrl) transportRef.current = null
    }
  }, [snapshot?.id, userId, onlineEnabled, notify])

  // Fetch secret word ONLY when this user is authoritative artist in drawing status
  useEffect(() => {
    const roomId = snapshot?.id
    if (!roomId || !snapshot) {
      setSecretWord(null)
      lastFetchedSecretTurnRef.current = ''
      return
    }
    const isArtistNow =
      snapshot.status === 'drawing' && snapshot.currentArtistId === userId
    if (!isArtistNow) {
      setSecretWord(null)
      lastFetchedSecretTurnRef.current = ''
      return
    }
    const key = `${roomId}:${snapshot.currentTurnIndex}`
    if (lastFetchedSecretTurnRef.current === key) return
    lastFetchedSecretTurnRef.current = key

    let cancelled = false
    void skGetMySecretWord(roomId)
      .then(res => {
        if (!cancelled) {
          setSecretWord(res.secretWord ?? null)
        }
      })
      .catch(() => {
        if (!cancelled) lastFetchedSecretTurnRef.current = ''
      })
    return () => {
      cancelled = true
    }
  }, [snapshot?.id, snapshot?.status, snapshot?.currentArtistId, snapshot?.currentTurnIndex, userId])

  // Audio victory cue & Hub XP refresh on verified match completion
  useEffect(() => {
    if (snapshot?.status === 'finished' && snapshot.xpAwarded) {
      const key = `${snapshot.id}:${snapshot.totalTurns}:${snapshot.eventSeq}`
      if (lastFinishedKeyRef.current !== key) {
        lastFinishedKeyRef.current = key
        playSkVictorySfx()
        onRefreshHubStats?.()
      }
    }
  }, [snapshot?.status, snapshot?.xpAwarded, snapshot?.id, snapshot?.totalTurns, snapshot?.eventSeq, onRefreshHubStats])

  const handleLeaveRoom = useCallback(async () => {
    const roomId = snapshotRef.current?.id
    clearOnlineSkRoomRef()
    setResumeRoomRef(null)
    setSnapshot(null)
    setSecretWord(null)
    if (!roomId) return
    try {
      await skLeaveOrKick(roomId)
    } catch {
      /* ignore leave error after local exit */
    }
  }, [])

  const hasOpenModalOrRoom = createOpen || practiceOpen || Boolean(snapshot)

  // Android / Capacitor hardware Back integration with active-match confirmation guard
  const backLeaveArmedRef = useRef(false)
  const backArmTimerRef = useRef<number | null>(null)
  useEffect(() => {
    setGameBackGuard(() => {
      if (createOpen) {
        setCreateOpen(false)
        return true
      }
      if (practiceOpen) {
        setPracticeOpen(false)
        return true
      }
      const cur = snapshotRef.current
      if (cur) {
        if ((cur.status === 'drawing' || cur.status === 'round_reveal') && !backLeaveArmedRef.current) {
          backLeaveArmedRef.current = true
          notify('Press Back again to leave the active Skribbl match.')
          if (backArmTimerRef.current !== null) window.clearTimeout(backArmTimerRef.current)
          backArmTimerRef.current = window.setTimeout(() => {
            backArmTimerRef.current = null
            backLeaveArmedRef.current = false
          }, 2500)
          return true
        }
        backLeaveArmedRef.current = false
        if (backArmTimerRef.current !== null) {
          window.clearTimeout(backArmTimerRef.current)
          backArmTimerRef.current = null
        }
        void handleLeaveRoom()
        return true
      }
      onExitToHub()
      return true
    })
    return () => {
      if (backArmTimerRef.current !== null) {
        window.clearTimeout(backArmTimerRef.current)
        backArmTimerRef.current = null
      }
      setGameBackGuard(null)
    }
  }, [createOpen, practiceOpen, hasOpenModalOrRoom, handleLeaveRoom, notify, onExitToHub])

  const enterRoom = (nextSnap: SkRoomSnapshot) => {
    setSnapshot(nextSnap)
    if (userId) {
      saveOnlineSkRoomRef({ userId, roomId: nextSnap.id, code: nextSnap.code })
      setResumeRoomRef({ userId, roomId: nextSnap.id, code: nextSnap.code, savedAt: Date.now() })
    }
  }

  const handlePlayOnline = async () => {
    if (!onlineEnabled || !userId || busyAction) return
    setBusyAction('matchmake')
    try {
      const room = await skFindPublicRoom()
      enterRoom(room)
      transportRef.current?.sendSyncPulse(room.eventSeq)
    } catch (err) {
      notify(formatSkRpcError(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleCreateSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!onlineEnabled || !userId || busyAction) return
    setBusyAction('create')
    try {
      const room = await skCreateRoom({
        visibility: createVisibility,
        roundCount: createRounds,
        drawTimeSec: createDrawTime,
        difficulty: createDifficulty,
      })
      setCreateOpen(false)
      enterRoom(room)
    } catch (err) {
      notify(formatSkRpcError(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleJoinCode = async (e: FormEvent) => {
    e.preventDefault()
    const clean = normalizeSkRoomCode(joinCode)
    if (!isValidSkRoomCode(clean)) {
      notify('Enter a valid 7-character room code.')
      return
    }
    setBusyAction('join_code')
    try {
      const room = await skJoinRoom({ code: clean })
      setJoinCode('')
      enterRoom(room)
    } catch (err) {
      notify(formatSkRpcError(err))
    } finally {
      setBusyAction(null)
    }
  }

  if (practiceOpen) {
    return (
      <div className="sk-root" data-no-page-swipe="true">
        <SkribblPractice
          userId={userId || 'local-practice'}
          reducedMotion={reducedMotion}
          onBack={() => setPracticeOpen(false)}
        />
      </div>
    )
  }

  if (snapshot) {
    return (
      <div className="sk-root" data-no-page-swipe="true">
        {snapshot.status === 'lobby' ? (
          <>
            <div className="sk-arena-topbar">
              <button type="button" className="games-back-pill" onClick={() => void handleLeaveRoom()}>
                <ArrowLeft size={14} /> Exit Room
              </button>
              <button type="button" className="sk-icon-btn" onClick={toggleMute} aria-label="Toggle sound">
                {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
              </button>
            </div>
            <SkribblLobby
              snapshot={snapshot}
              currentUserId={userId}
              onlineUserIds={onlineUserIds}
              busyAction={busyAction}
              notify={notify}
              onSharePost={onSharePost}
              onToggleReady={async nextReady => {
                setBusyAction('ready')
                try {
                  const res = await skSetReady(snapshot.id, nextReady)
                  setSnapshot(res)
                  transportRef.current?.sendSyncPulse(res.eventSeq)
                } catch (err) {
                  notify(formatSkRpcError(err))
                } finally {
                  setBusyAction(null)
                }
              }}
              onUpdateSettings={async (rounds, drawTime, difficulty, visibility) => {
                setBusyAction('settings')
                try {
                  const res = await skUpdateSettings(snapshot.id, rounds, drawTime, difficulty, visibility)
                  setSnapshot(res)
                  transportRef.current?.sendSyncPulse(res.eventSeq)
                } catch (err) {
                  notify(formatSkRpcError(err))
                } finally {
                  setBusyAction(null)
                }
              }}
              onStartMatch={async () => {
                setBusyAction('start')
                try {
                  const res = await skStartMatch(snapshot.id)
                  setSnapshot(res)
                  transportRef.current?.sendSyncPulse(res.eventSeq)
                } catch (err) {
                  notify(formatSkRpcError(err))
                } finally {
                  setBusyAction(null)
                }
              }}
              onLeaveOrKick={async targetId => {
                if (!targetId || targetId === userId) {
                  await handleLeaveRoom()
                  return
                }
                try {
                  await skLeaveOrKick(snapshot.id, targetId)
                  const latest = await skGetRoomSnapshot(snapshot.id)
                  setSnapshot(latest)
                } catch (err) {
                  notify(formatSkRpcError(err))
                }
              }}
              onClaimHost={async () => {
                setBusyAction('claim_host')
                try {
                  const res = await skClaimHost(snapshot.id)
                  setSnapshot(res)
                } catch (err) {
                  notify(formatSkRpcError(err))
                } finally {
                  setBusyAction(null)
                }
              }}
              onLoadFriends={() => skListInvitableFriends(snapshot.id)}
              onSendInvites={async ids => {
                const sent = await skInviteFriends(snapshot.id, ids)
                notify(sent > 0 ? `Sent ${sent} Skribbl invite${sent > 1 ? 's' : ''}!` : 'No invites sent.')
              }}
            />
          </>
        ) : snapshot.status === 'finished' ? (
          <SkribblSummary
            snapshot={snapshot}
            currentUserId={userId}
            busyAction={busyAction}
            onSharePost={onSharePost}
            onRematch={async () => {
              setBusyAction('rematch')
              try {
                const res = await skRematchRoom(snapshot.id)
                setSnapshot(res)
                transportRef.current?.sendSyncPulse(res.eventSeq)
              } catch (err) {
                notify(formatSkRpcError(err))
              } finally {
                setBusyAction(null)
              }
            }}
            onExit={() => void handleLeaveRoom()}
          />
        ) : (
          <SkribblArena
            snapshot={snapshot}
            currentUserId={userId}
            secretWord={secretWord}
            onlineUserIds={onlineUserIds}
            reducedMotion={reducedMotion}
            muted={muted}
            realtimeStatus={realtimeStatus}
            canvasHandleRef={canvasHandleRef}
            onToggleMute={toggleMute}
            onEmitDrawPacket={pkt => transportRef.current?.sendDrawPacket(pkt)}
            onSubmitGuess={async guess => {
              try {
                const res = await skSubmitGuess(snapshot.id, guess)
                if (res.snapshot) {
                  setSnapshot(res.snapshot)
                  transportRef.current?.sendSyncPulse(res.snapshot.eventSeq)
                }
                return res
              } catch (err) {
                notify(formatSkRpcError(err))
                return null
              }
            }}
            onTriggerTick={async () => {
              try {
                const res = await skTickRoom(snapshot.id)
                setSnapshot(res)
              } catch {
                /* ignore periodic tick failure */
              }
            }}
            onClaimHost={async () => {
              try {
                const res = await skClaimHost(snapshot.id)
                setSnapshot(res)
              } catch (err) {
                notify(formatSkRpcError(err))
              }
            }}
            onLeaveRoom={handleLeaveRoom}
          />
        )}
      </div>
    )
  }

  return (
    <div className="sk-root" data-no-page-swipe="true">
      <div className="sk-arena-topbar">
        <button type="button" className="games-back-pill" onClick={onExitToHub}>
          <ArrowLeft size={14} /> All Games
        </button>
        <div className="sk-top-actions">
          <button
            type="button"
            className="sk-icon-btn"
            aria-label="Refresh lobbies"
            onClick={() => void loadDiscovery()}
          >
            <RefreshCw size={15} className={loadingDiscovery ? 'sk-spin' : ''} />
          </button>
          <button
            type="button"
            className="sk-icon-btn"
            aria-label={muted ? 'Unmute game sounds' : 'Mute game sounds'}
            onClick={toggleMute}
          >
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
        </div>
      </div>

      {/* Hero Entry Card */}
      <section className="games-card sk-hub-hero">
        <div className="sk-hero-badge">
          <Palette size={14} /> SKRIBBL CAMPUS
        </div>
        <h2>Draw fast. Guess faster.</h2>
        <p>
          2–12 player real-time PixiJS drawing arena with live hints, speed bonuses, friend rooms, and CAMPUS XP.
        </p>

        <div className="sk-hub-actions">
          <button
            type="button"
            className="games-cta-primary"
            disabled={!onlineEnabled || !userId || busyAction !== null}
            onClick={() => void handlePlayOnline()}
          >
            <Globe size={15} /> {busyAction === 'matchmake' ? 'Finding Match…' : 'Play Online'}
          </button>
          <button
            type="button"
            className="games-cta-secondary"
            disabled={!onlineEnabled || !userId || busyAction !== null}
            onClick={() => setCreateOpen(true)}
          >
            <Plus size={15} /> Create Room
          </button>
          <button
            type="button"
            className="games-cta-secondary"
            onClick={() => setPracticeOpen(true)}
          >
            <Brush size={15} /> Solo Practice
          </button>
        </div>
      </section>

      {resumeRoomRef && onlineEnabled && (
        <section className="games-card games-resume-card">
          <div>
            <span className="games-eyebrow">ACTIVE SKRIBBL SESSION</span>
            <b>Rejoin room {resumeRoomRef.code}</b>
          </div>
          <button
            type="button"
            className="games-cta-primary games-small-btn"
            onClick={() => {
              void skJoinRoom({ roomId: resumeRoomRef.roomId })
                .then(enterRoom)
                .catch(err => {
                  clearOnlineSkRoomRef()
                  setResumeRoomRef(null)
                  notify(formatSkRpcError(err))
                })
            }}
          >
            <Play size={13} /> Resume
          </button>
        </section>
      )}

      {onlineEnabled && (
        <form className="games-card games-join-bar" onSubmit={e => void handleJoinCode(e)}>
          <input
            type="text"
            autoCapitalize="characters"
            maxLength={7}
            placeholder="7-char room code (e.g. SK7R9M2)"
            value={joinCode}
            onChange={e => setJoinCode(normalizeSkRoomCode(e.target.value))}
          />
          <button
            type="submit"
            className="games-cta-primary games-small-btn"
            disabled={!isValidSkRoomCode(joinCode) || busyAction === 'join_code'}
          >
            <KeyRound size={13} /> {busyAction === 'join_code' ? 'Joining…' : 'Join'}
          </button>
        </form>
      )}

      {/* Pending Invites */}
      {myInvites.length > 0 && (
        <section className="games-section">
          <div className="games-section-head">
            <h3>Room Invites</h3>
            <span>{myInvites.length} open</span>
          </div>
          {myInvites.map(inv => (
            <article key={inv.inviteId} className="games-card games-invite-banner">
              <div className="games-invite-banner-copy">
                <b>{inv.inviterName} invited you to Skribbl</b>
                <small>{inv.roundCount} rounds · {inv.difficulty} · {inv.playerCount}/{inv.maxPlayers} players</small>
              </div>
              <div className="games-invite-banner-actions">
                <button
                  type="button"
                  className="games-cta-secondary games-xs-btn"
                  onClick={() => {
                    void skRespondInvite(inv.inviteId, false).then(() => loadDiscovery())
                  }}
                >
                  Decline
                </button>
                <button
                  type="button"
                  className="games-cta-primary games-xs-btn"
                  onClick={() => {
                    void skRespondInvite(inv.inviteId, true)
                      .then(r => {
                        if (r) enterRoom(r)
                      })
                      .catch(err => notify(formatSkRpcError(err)))
                  }}
                >
                  Join
                </button>
              </div>
            </article>
          ))}
        </section>
      )}

      {/* Friends & Open Public Lobbies */}
      {(friendLobbies.length > 0 || publicLobbies.length > 0) && (
        <section className="games-section">
          <div className="games-section-head">
            <h3>Live Rooms</h3>
            <span><Sparkles size={12} /> Join instantly</span>
          </div>
          {[...friendLobbies, ...publicLobbies].slice(0, 8).map(lobby => (
            <article key={lobby.roomId} className="games-card sk-lobby-item">
              <div>
                <b>{lobby.hostDisplayName}&apos;s Room</b>
                <small>
                  {lobby.playerCount}/{lobby.maxPlayers} players · {lobby.roundCount} rounds · {lobby.drawTimeSec}s · {lobby.difficulty}
                </small>
              </div>
              <button
                type="button"
                className="games-cta-primary games-xs-btn"
                onClick={() => {
                  void skJoinRoom({ roomId: lobby.roomId })
                    .then(enterRoom)
                    .catch(err => notify(formatSkRpcError(err)))
                }}
              >
                Join
              </button>
            </article>
          ))}
        </section>
      )}

      {createOpen && (
        <div className="sk-modal-backdrop" role="dialog" aria-modal="true" aria-label="Create Skribbl room">
          <form className="games-card sk-modal-card" onSubmit={e => void handleCreateSubmit(e)}>
            <div className="games-card-head">
              <b>Host Skribbl Campus</b>
              <span className="games-muted-pill">2–12 Players</span>
            </div>

            <div className="sk-setting-row">
              <label>Access</label>
              <div className="sk-pill-group">
                {(['private', 'friends', 'public'] as SkRoomVisibility[]).map(v => (
                  <button
                    key={v}
                    type="button"
                    className={`sk-opt-pill ${createVisibility === v ? 'on' : ''}`}
                    onClick={() => setCreateVisibility(v)}
                  >
                    {v === 'private' ? <Lock size={11} /> : v === 'friends' ? <Users size={11} /> : <Globe size={11} />}
                    {v.charAt(0).toUpperCase() + v.slice(1)}
                  </button>
                ))}
              </div>
            </div>

            <div className="sk-setting-row">
              <label>Rounds</label>
              <div className="sk-pill-group">
                {[2, 3, 5, 7].map(n => (
                  <button
                    key={n}
                    type="button"
                    className={`sk-opt-pill ${createRounds === n ? 'on' : ''}`}
                    onClick={() => setCreateRounds(n)}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>

            <div className="sk-setting-row">
              <label>Draw Time</label>
              <div className="sk-pill-group">
                {([45, 60, 75, 90, 120] as SkDrawTimeSec[]).map(sec => (
                  <button
                    key={sec}
                    type="button"
                    className={`sk-opt-pill ${createDrawTime === sec ? 'on' : ''}`}
                    onClick={() => setCreateDrawTime(sec)}
                  >
                    {sec}s
                  </button>
                ))}
              </div>
            </div>

            <div className="sk-setting-row">
              <label>Difficulty</label>
              <div className="sk-pill-group">
                {(['mixed', 'easy', 'medium', 'hard'] as SkDifficulty[]).map(d => (
                  <button
                    key={d}
                    type="button"
                    className={`sk-opt-pill ${createDifficulty === d ? 'on' : ''}`}
                    onClick={() => setCreateDifficulty(d)}
                  >
                    {d.charAt(0).toUpperCase() + d.slice(1)}
                  </button>
                ))}
              </div>
            </div>

            <div className="sk-modal-actions">
              <button type="button" className="games-cta-secondary" onClick={() => setCreateOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="games-cta-primary" disabled={busyAction === 'create'}>
                {busyAction === 'create' ? 'Creating…' : 'Create Room'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
