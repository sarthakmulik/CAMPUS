import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { lazyWithRetry } from '../../lib/lazyWithRetry'
import {
  ArrowLeft, Check, CheckCircle2, Copy, Crown, Globe, LocateFixed, Lock, LogOut, MapPin,
  Play, Radio, Settings2, Share2, ShieldAlert, ShieldCheck, UserPlus, Users, X,
} from 'lucide-react'
import * as db from '../../lib/db'
import AvatarImage from '../AvatarImage'
import {
  checkGpsPermission,
  getCurrentGpsFix,
  verifyCompulsoryGps,
  type GpsPermissionState,
} from '../../lib/games/geolocation'
import { clearActiveGameSession, saveActiveGameSession } from '../../lib/games/sessionStore'
import { onAppPause, onAppResume } from '../../platform/lifecycle'
import { setGameBackGuard } from '../../platform/nativeNavigation'
import type {
  GameInvitableFriend,
  GameLocationMode,
  GameMatchState,
  GameRoomDetail,
  GameRoomVisibility,
  GameZoneShrinkSpeed,
} from '../../lib/games/types'

const TacticalMap3D = lazyWithRetry(() => import('./TacticalMap3D'))

type Props = {
  room: GameRoomDetail
  currentUserId: string
  notify: (msg: string) => void
  onRoomUpdated: (room: GameRoomDetail | null) => void
  onMatchStarted: (matchId: string, initial?: GameMatchState) => void
  onBackHome: () => void
  onOpenProfile: (profileId: string) => void
}

export default function GameLobby({
  room,
  currentUserId,
  notify,
  onRoomUpdated,
  onMatchStarted,
  onBackHome,
  onOpenProfile,
}: Props) {
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [liveStatus, setLiveStatus] = useState<string>('CONNECTING')
  const [inviteOpen, setInviteOpen] = useState(false)
  const [friends, setFriends] = useState<GameInvitableFriend[]>([])
  const [friendsLoading, setFriendsLoading] = useState(false)
  const [friendSearch, setFriendSearch] = useState('')
  const [invitingId, setInvitingId] = useState<string | null>(null)

  const [editOpen, setEditOpen] = useState(false)
  const [editDuration, setEditDuration] = useState(room.durationMin)
  const [editHunters, setEditHunters] = useState(room.hunterCount)
  const [editRadius, setEditRadius] = useState(room.radiusM)
  const [editVisibility, setEditVisibility] = useState<GameRoomVisibility>(room.visibility)
  const [editShrink, setEditShrink] = useState<GameZoneShrinkSpeed>(room.zoneShrinkSpeed)
  const [editLocationMode, setEditLocationMode] = useState<GameLocationMode>(room.locationMode)
  const [editAbilities, setEditAbilities] = useState(room.abilitiesEnabled)

  const me = room.members.find(m => m.userId === currentUserId) ?? null
  const isHost = room.hostId === currentUserId
  const [safetyChecked, setSafetyChecked] = useState<boolean>(me?.safetyAccepted ?? false)
  const [gpsStatus, setGpsStatus] = useState<GpsPermissionState>('prompt')
  const [selfPreviewFix, setSelfPreviewFix] = useState<{ lat: number; lng: number; accuracyM: number } | null>(null)
  const [confirmLeave, setConfirmLeave] = useState(false)
  const [confirmKickId, setConfirmKickId] = useState<string | null>(null)
  const actionLockRef = useRef(false)
  const mountedRef = useRef(true)
  const pullDebounceRef = useRef<number | null>(null)
  const confirmKickTimerRef = useRef<number | null>(null)
  const confirmLeaveTimerRef = useRef<number | null>(null)
  const liveStatusRef = useRef<string>('CONNECTING')
  liveStatusRef.current = liveStatus
  const onRoomUpdatedRef = useRef(onRoomUpdated)
  onRoomUpdatedRef.current = onRoomUpdated
  const onMatchStartedRef = useRef(onMatchStarted)
  onMatchStartedRef.current = onMatchStarted
  const onBackHomeRef = useRef(onBackHome)
  onBackHomeRef.current = onBackHome

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (confirmKickTimerRef.current !== null) window.clearTimeout(confirmKickTimerRef.current)
      if (confirmLeaveTimerRef.current !== null) window.clearTimeout(confirmLeaveTimerRef.current)
    }
  }, [])

  useEffect(() => {
    setSafetyChecked(me?.safetyAccepted ?? false)
  }, [me?.safetyAccepted])

  const auditGps = useCallback(() => {
    void checkGpsPermission().then(st => {
      if (!mountedRef.current) return
      setGpsStatus(st)
      if (st === 'granted') {
        void getCurrentGpsFix(8000)
          .then(fix => {
            if (mountedRef.current) {
              setSelfPreviewFix({ lat: fix.lat, lng: fix.lng, accuracyM: fix.accuracyM })
            }
          })
          .catch(() => undefined)
      }
    })
  }, [])

  useEffect(() => {
    auditGps()
  }, [auditGps])

  useEffect(() => {
    setEditDuration(room.durationMin)
    setEditHunters(room.hunterCount)
    setEditRadius(room.radiusM)
    setEditVisibility(room.visibility)
    setEditShrink(room.zoneShrinkSpeed)
    setEditLocationMode(room.locationMode)
    setEditAbilities(room.abilitiesEnabled)
  }, [
    room.durationMin,
    room.hunterCount,
    room.radiusM,
    room.visibility,
    room.zoneShrinkSpeed,
    room.locationMode,
    room.abilitiesEnabled,
  ])

  const refreshRoom = useCallback(async () => {
    try {
      const latest = await db.fetchGameRoomDetail(room.id)
      onRoomUpdatedRef.current(latest)
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      if (/unavailable|not found|closed|ended|cancelled/i.test(msg)) {
        onRoomUpdatedRef.current(null)
      }
      // Transient offline blips keep the lobby intact and retry automatically
    }
  }, [room.id])

  useEffect(() => {
    saveActiveGameSession({
      userId: currentUserId,
      roomId: room.id,
      roomCode: room.code,
      roomName: room.name,
      matchId: room.activeMatchId ?? null,
    })
  }, [currentUserId, room.id, room.code, room.name, room.activeMatchId])

  useEffect(() => {
    setGameBackGuard(() => {
      if (inviteOpen) {
        setInviteOpen(false)
        return true
      }
      if (editOpen) {
        setEditOpen(false)
        return true
      }
      onBackHomeRef.current()
      return true
    })
    return () => setGameBackGuard(null)
  }, [inviteOpen, editOpen])

  useEffect(() => {
    const triggerDebounced = () => {
      if (pullDebounceRef.current !== null) window.clearTimeout(pullDebounceRef.current)
      pullDebounceRef.current = window.setTimeout(() => {
        pullDebounceRef.current = null
        void refreshRoom()
      }, 180)
    }
    const unsub = db.subscribeGameRoom(
      room.id,
      triggerDebounced,
      status => setLiveStatus(status),
    )
    // Snappy fallback lobby sync guarantees players joining/leaving always show automatically
    let tick = 0
    let syncTimer: number | null = null
    const startSyncTimer = () => {
      if (syncTimer !== null) return
      syncTimer = window.setInterval(() => {
        tick += 1
        if (liveStatusRef.current === 'SUBSCRIBED' && tick % 2 === 1) return
        void refreshRoom()
      }, 3000)
    }
    const stopSyncTimer = () => {
      if (syncTimer !== null) {
        window.clearInterval(syncTimer)
        syncTimer = null
      }
    }
    startSyncTimer()

    const onOnline = () => {
      auditGps()
      void refreshRoom()
    }
    window.addEventListener('online', onOnline)
    const unsubPause = onAppPause(() => {
      stopSyncTimer()
    })
    const unsubResume = onAppResume(() => {
      startSyncTimer()
      auditGps()
      void refreshRoom()
    })
    return () => {
      unsub()
      if (pullDebounceRef.current !== null) window.clearTimeout(pullDebounceRef.current)
      stopSyncTimer()
      window.removeEventListener('online', onOnline)
      unsubPause()
      unsubResume()
    }
  }, [room.id, refreshRoom, auditGps])

  useEffect(() => {
    if (room.status === 'in_progress' && room.activeMatchId) {
      onMatchStartedRef.current(room.activeMatchId)
    }
  }, [room.status, room.activeMatchId])

  const handleStartMatch = async () => {
    if (actionLockRef.current) return
    if (!allReady) {
      notify('Need at least 2 ready players with safety guidelines confirmed.')
      return
    }
    actionLockRef.current = true
    setBusyAction('start')
    try {
      const gpsCheck = await verifyCompulsoryGps()
      setGpsStatus(gpsCheck.state)
      if (!gpsCheck.ok) {
        notify(gpsCheck.reason ?? 'Precise GPS must stay enabled to start Manhunt.')
        return
      }
      if (gpsCheck.fix) {
        setSelfPreviewFix({ lat: gpsCheck.fix.lat, lng: gpsCheck.fix.lng, accuracyM: gpsCheck.fix.accuracyM })
      }
      const match = await db.startGameMatch(room.id)
      onMatchStarted(match.id, match)
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      actionLockRef.current = false
      setBusyAction(null)
    }
  }

  const copyRoomCode = async () => {
    const shareText = `Join my CAMPUS Manhunt room "${room.name}" — code: ${room.code}\n${window.location.origin}/#game/${room.code}`
    try {
      await navigator.clipboard.writeText(room.code)
      notify(`Copied room code ${room.code}.`)
    } catch {
      notify(shareText)
    }
  }

  const shareRoomLink = async () => {
    const url = `${window.location.origin}/#game/${room.code}`
    if (navigator.share) {
      try {
        await navigator.share({
          title: `CAMPUS Manhunt: ${room.name}`,
          text: `Join my Manhunt match on CAMPUS using code ${room.code}`,
          url,
        })
        return
      } catch {
        // User cancelled or native sheet unavailable — copy fallback below
      }
    }
    try {
      await navigator.clipboard.writeText(url)
      notify(`Invite link copied (#game/${room.code}).`)
    } catch {
      notify(`Share code: ${room.code}`)
    }
  }

  const enableGpsAccess = async (): Promise<boolean> => {
    const check = await verifyCompulsoryGps()
    setGpsStatus(check.state)
    if (!check.ok) {
      notify(check.reason ?? 'Precise GPS permission is mandatory to play Real-World Manhunt.')
      return false
    }
    if (check.fix) {
      setSelfPreviewFix({ lat: check.fix.lat, lng: check.fix.lng, accuracyM: check.fix.accuracyM })
    }
    return true
  }

  const toggleReady = async () => {
    if (!me || actionLockRef.current) return
    const nextReady = !me.isReady
    if (nextReady && !safetyChecked) {
      notify('Please confirm pedestrian safety guidelines before readying up.')
      return
    }
    actionLockRef.current = true
    setBusyAction('ready')
    try {
      if (nextReady) {
        const granted = await enableGpsAccess()
        if (!granted) return
      }
      const updated = await db.setGameRoomReady(room.id, nextReady, safetyChecked)
      onRoomUpdated(updated)
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      actionLockRef.current = false
      setBusyAction(null)
    }
  }

  const handleLeaveOrKick = async (targetUserId?: string) => {
    if (actionLockRef.current) return
    actionLockRef.current = true
    const isSelf = !targetUserId || targetUserId === currentUserId
    setBusyAction(targetUserId ?? 'leave')
    try {
      const res = await db.leaveOrKickGameRoom(room.id, targetUserId)
      if (isSelf || res.roomClosed) {
        clearActiveGameSession()
        onRoomUpdated(null)
        notify(isHost && isSelf ? 'Room closed and lobby cleared.' : 'Left the room.')
      } else if (res.room) {
        onRoomUpdated(res.room)
        notify('Participant removed.')
      }
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      actionLockRef.current = false
      setBusyAction(null)
    }
  }

  const openInvitesDrawer = async () => {
    setInviteOpen(true)
    setFriendsLoading(true)
    try {
      const rows = await db.listInvitableFriends(room.id)
      setFriends(rows)
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setFriendsLoading(false)
    }
  }

  const sendInvite = async (friendId: string) => {
    setInvitingId(friendId)
    try {
      await db.inviteFriendToGame(room.id, friendId)
      setFriends(prev =>
        prev.map(f => (f.id === friendId ? { ...f, alreadyInvited: true } : f)),
      )
      notify('Invite sent! Your friend received a notification.')
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setInvitingId(null)
    }
  }

  const saveHostSettings = async () => {
    setBusyAction('save-settings')
    try {
      const updated = await db.updateGameRoomSettings(room.id, {
        durationMin: editDuration,
        hunterCount: Math.min(editHunters, Math.max(1, room.maxPlayers - 1)),
        radiusM: editRadius,
        visibility: editVisibility,
        zoneShrinkSpeed: editShrink,
        locationMode: editLocationMode,
        abilitiesEnabled: editAbilities,
      })
      onRoomUpdated(updated)
      setEditOpen(false)
      notify('Match configuration updated for all players.')
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setBusyAction(null)
    }
  }

  const allReady =
    room.members.length >= 2 &&
    room.members.every(m => m.isReady && m.safetyAccepted)

  const filteredFriends = friends.filter(f => {
    const q = friendSearch.trim().toLowerCase()
    if (!q) return true
    return (
      f.displayName.toLowerCase().includes(q) ||
      (f.username ?? '').toLowerCase().includes(q)
    )
  })

  return (
    <div className="games-stack">
      {/* Lobby Top Bar */}
      <div className="games-lobby-topbar">
        <button type="button" className="games-back-pill" onClick={onBackHome}>
          <ArrowLeft size={15} /> Lobby Home
        </button>
        <span className={`games-live-dot ${liveStatus === 'SUBSCRIBED' ? 'on' : ''}`}>
          <Radio size={12} /> {liveStatus === 'SUBSCRIBED' ? 'Live Sync' : 'Syncing…'}
        </span>
      </div>

      {/* Room Identity + 6-Char Invite Code Card */}
      <section className="games-card games-lobby-hero">
        <div className="games-lobby-hero-head">
          <div>
            <span className="games-eyebrow">MANHUNT LOBBY · {room.visibility.toUpperCase()}</span>
            <h2 className="games-lobby-title">{room.name}</h2>
            <p className="games-lobby-area">
              <MapPin size={13} aria-hidden="true" /> {room.arenaName} · {room.radiusM}m radius
            </p>
          </div>
          <div className="games-code-box">
            <small>ROOM CODE</small>
            <strong>{room.code}</strong>
            <div className="games-code-actions">
              <button
                type="button"
                className="icon-button"
                title="Copy room code"
                onClick={() => void copyRoomCode()}
              >
                <Copy size={14} />
              </button>
              <button
                type="button"
                className="icon-button"
                title="Share invite link"
                onClick={() => void shareRoomLink()}
              >
                <Share2 size={14} />
              </button>
            </div>
          </div>
        </div>

        {/* Config Specs Strip */}
        <div className="games-spec-grid">
          <div>
            <small>Players</small>
            <b>{room.playerCount} / {room.maxPlayers}</b>
          </div>
          <div>
            <small>Hunters</small>
            <b>{room.hunterCount}</b>
          </div>
          <div>
            <small>Duration</small>
            <b>{room.durationMin} min</b>
          </div>
          <div>
            <small>Head Start</small>
            <b>{room.headStartSec}s</b>
          </div>
          <div>
            <small>Zone Shrink</small>
            <b>{room.zoneShrinkSpeed}</b>
          </div>
          <div>
            <small>Map Intel</small>
            <b>{room.locationMode === 'live_turns' ? 'Live Turns' : 'Tactical'}</b>
          </div>
        </div>

        {isHost && (
          <div className="games-lobby-host-tools">
            <button
              type="button"
              className="secondary-button games-small-btn"
              onClick={() => setEditOpen(v => !v)}
            >
              <Settings2 size={14} /> {editOpen ? 'Close Settings' : 'Edit Rules'}
            </button>
            <button
              type="button"
              className="secondary-button games-small-btn"
              onClick={() => void openInvitesDrawer()}
            >
              <UserPlus size={14} /> Invite Friends
            </button>
          </div>
        )}

        {editOpen && isHost && (
          <div className="games-edit-panel">
            <div className="games-grid-two">
              <label className="games-field">
                <span>Radius ({editRadius} m)</span>
                <input
                  type="range"
                  min={150}
                  max={3000}
                  step={50}
                  value={editRadius}
                  onChange={e => setEditRadius(Number(e.target.value))}
                />
              </label>
              <label className="games-field">
                <span>Duration ({editDuration} min)</span>
                <input
                  type="range"
                  min={5}
                  max={60}
                  step={5}
                  value={editDuration}
                  onChange={e => setEditDuration(Number(e.target.value))}
                />
              </label>
            </div>
            <div className="games-grid-three">
              <label className="games-field">
                <span>Privacy</span>
                <select
                  value={editVisibility}
                  onChange={e => setEditVisibility(e.target.value as GameRoomVisibility)}
                >
                  <option value="private">Private</option>
                  <option value="friends">Friends</option>
                  <option value="public">Public</option>
                </select>
              </label>
              <label className="games-field">
                <span>Hunters</span>
                <select
                  value={editHunters}
                  onChange={e => setEditHunters(Number(e.target.value))}
                >
                  {Array.from({ length: Math.max(1, room.maxPlayers - 1) }, (_, i) => i + 1)
                    .slice(0, 8)
                    .map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
              <label className="games-field">
                <span>Location Mode</span>
                <select
                  value={editLocationMode}
                  onChange={e => setEditLocationMode(e.target.value as GameLocationMode)}
                >
                  <option value="tactical_clues">Tactical</option>
                  <option value="live_turns">Live Turns</option>
                </select>
              </label>
            </div>
            <div className="games-grid-two">
              <label className="games-field">
                <span>Shrink Speed</span>
                <select
                  value={editShrink}
                  onChange={e => setEditShrink(e.target.value as GameZoneShrinkSpeed)}
                >
                  <option value="slow">Slow</option>
                  <option value="normal">Normal</option>
                  <option value="fast">Fast</option>
                  <option value="none">None</option>
                </select>
              </label>
              <label className="games-switch-inline">
                <span>Abilities</span>
                <input
                  type="checkbox"
                  checked={editAbilities}
                  onChange={e => setEditAbilities(e.target.checked)}
                />
              </label>
            </div>
            <button
              type="button"
              className="primary-button games-small-btn"
              disabled={busyAction === 'save-settings'}
              onClick={() => void saveHostSettings()}
            >
              {busyAction === 'save-settings' ? 'Saving…' : 'Save & Notify Room'}
            </button>
          </div>
        )}
      </section>

      {/* Joined Players Roster */}
      <section className="games-card" aria-label="Lobby players">
        <div className="games-card-head">
          <b><Users size={14} /> Squad Roster ({room.readyCount}/{room.playerCount} ready)</b>
          {!isHost && (
            <button
              type="button"
              className="games-inline-link"
              onClick={() => void openInvitesDrawer()}
            >
              <UserPlus size={12} /> Invite
            </button>
          )}
        </div>

        <ul className="games-roster-list">
          {room.members.map(member => (
            <li key={member.userId} className="games-roster-row">
              <button
                type="button"
                className="games-roster-profile"
                onClick={() => onOpenProfile(member.userId)}
              >
                <AvatarImage
                  src={member.avatarUrl}
                  alt={member.displayName}
                  className="games-avatar-img"
                  fallback={<span className="games-avatar-fallback">{db.initialsFor(member.displayName)}</span>}
                />
                <div className="games-roster-copy">
                  <b>
                    {member.displayName}
                    {member.isHost && (
                      <span className="games-host-tag" title="Room host">
                        <Crown size={11} /> Host
                      </span>
                    )}
                  </b>
                  <small>
                    @{member.username ?? 'player'}
                    {member.collegeShortName ? ` · ${member.collegeShortName}` : ''}
                  </small>
                </div>
              </button>

              <div className="games-roster-state">
                <span className={`games-ready-pill ${member.isReady ? 'ready' : ''}`}>
                  {member.isReady ? <><CheckCircle2 size={12} /> Ready</> : 'Waiting'}
                </span>
                {isHost && member.userId !== currentUserId && (
                  confirmKickId === member.userId ? (
                    <button
                      type="button"
                      className="games-kick-confirm"
                      disabled={busyAction === member.userId}
                      onClick={() => {
                        setConfirmKickId(null)
                        void handleLeaveOrKick(member.userId)
                      }}
                    >
                      Kick?
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="games-kick-btn"
                      title={`Remove ${member.displayName}`}
                      disabled={busyAction === member.userId}
                      onClick={() => {
                        setConfirmKickId(member.userId)
                        if (confirmKickTimerRef.current !== null) window.clearTimeout(confirmKickTimerRef.current)
                        confirmKickTimerRef.current = window.setTimeout(() => {
                          confirmKickTimerRef.current = null
                          setConfirmKickId(c => (c === member.userId ? null : c))
                        }, 3500)
                      }}
                    >
                      <X size={14} />
                    </button>
                  )
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>

      {/* Live 3D Play Boundary Preview */}
      <section className="games-card" aria-label="Play area 3D map preview">
        <div className="games-card-head">
          <b><MapPin size={14} /> 3D Play Zone Preview</b>
          <span className="games-muted-pill">{room.radiusM}m</span>
        </div>
        <Suspense fallback={<div className="games-skel games-skel-map" />}>
          <TacticalMap3D
            centerLat={room.centerLat}
            centerLng={room.centerLng}
            boundaryRadiusM={room.radiusM}
            height={210}
            editableCenter={isHost && room.status === 'lobby'}
            selfFix={selfPreviewFix}
            onCenterChange={
              isHost
                ? (lat, lng) => {
                    void db.updateGameRoomSettings(room.id, {
                      arenaId: null,
                      centerLat: lat,
                      centerLng: lng,
                    }).then(onRoomUpdated).catch(err => notify(db.friendlyMessage(err)))
                  }
                : undefined
            }
            onMapError={msg => notify(msg)}
          />
        </Suspense>
      </section>

      {/* Safety Acceptance & Primary Controls */}
      <section className="games-card games-lobby-controls">
        <div className={`games-gps-banner ${gpsStatus === 'granted' ? 'ok' : gpsStatus === 'denied' || gpsStatus === 'coarse_only' ? 'bad' : ''}`}>
          <span>
            <LocateFixed size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />
            {gpsStatus === 'granted'
              ? `Precise GPS Ready${selfPreviewFix ? ` (±${Math.round(selfPreviewFix.accuracyM)}m)` : ''}`
              : gpsStatus === 'coarse_only'
                ? 'Approximate location only — switch to Precise GPS to play'
                : gpsStatus === 'denied'
                  ? 'Location blocked — enable Precise GPS in system settings'
                  : 'Compulsory GPS permission needed before match start'}
          </span>
          {gpsStatus !== 'granted' && (
            <button
              type="button"
              className="secondary-button games-xs-btn"
              onClick={() => void enableGpsAccess()}
            >
              Enable GPS
            </button>
          )}
        </div>

        <label className="games-safety-check">
          <input
            type="checkbox"
            checked={safetyChecked}
            onChange={e => setSafetyChecked(e.target.checked)}
          />
          <span>
            <ShieldCheck size={14} aria-hidden="true" /> I agree to play safely in pedestrian areas, respect private property &amp; boundaries, and prioritize awareness over speed.
          </span>
        </label>

        <div className="games-lobby-action-bar">
          {!confirmLeave ? (
            <button
              type="button"
              className="secondary-button games-leave-btn"
              disabled={busyAction === 'leave'}
              onClick={() => {
                setConfirmLeave(true)
                if (confirmLeaveTimerRef.current !== null) window.clearTimeout(confirmLeaveTimerRef.current)
                confirmLeaveTimerRef.current = window.setTimeout(() => {
                  confirmLeaveTimerRef.current = null
                  setConfirmLeave(false)
                }, 4000)
              }}
            >
              <LogOut size={14} /> {isHost ? 'Close Room' : 'Leave'}
            </button>
          ) : (
            <button
              type="button"
              className="secondary-button games-leave-btn games-danger-btn"
              disabled={busyAction === 'leave'}
              onClick={() => {
                setConfirmLeave(false)
                void handleLeaveOrKick()
              }}
            >
              <LogOut size={14} /> Tap to {isHost ? 'Close' : 'Leave'}
            </button>
          )}

          <button
            type="button"
            className={me?.isReady ? 'secondary-button' : 'primary-button'}
            disabled={busyAction === 'ready'}
            onClick={() => void toggleReady()}
          >
            {me?.isReady ? <><Lock size={14} /> Unready</> : <><Check size={14} /> Ready Up</>}
          </button>

          {isHost && (
            <button
              type="button"
              className="primary-button games-start-btn"
              disabled={busyAction === 'start'}
              onClick={() => void handleStartMatch()}
            >
              <Play size={14} /> {busyAction === 'start' ? 'Starting…' : 'Start Match'}
            </button>
          )}
        </div>

        {isHost && !allReady && (
          <p className="games-lobby-hint">
            <ShieldAlert size={13} /> Invite at least 1 friend ({Math.max(0, 2 - room.playerCount)} more needed) and have everyone mark Ready.
          </p>
        )}
      </section>

      {/* Friend Invite Modal */}
      {inviteOpen && (
        <div
          className="games-modal-backdrop"
          data-no-page-swipe="true"
          role="dialog"
          aria-modal="true"
          aria-labelledby="games-invite-title"
          onClick={e => { if (e.target === e.currentTarget) setInviteOpen(false) }}
        >
          <div className="games-modal-sheet">
            <header className="games-modal-head">
              <div>
                <span className="games-eyebrow">INVITE CAMPUS FRIENDS</span>
                <h2 id="games-invite-title">Send Room Invite</h2>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close invites modal"
                onClick={() => setInviteOpen(false)}
              >
                <X size={20} />
              </button>
            </header>

            <input
              type="search"
              className="games-search-input"
              placeholder="Search people you follow or mutual friends…"
              value={friendSearch}
              onChange={e => setFriendSearch(e.target.value)}
            />

            <div className="games-invite-list">
              {friendsLoading ? (
                <p className="games-empty-inline">Loading friends list…</p>
              ) : filteredFriends.length === 0 ? (
                <p className="games-empty-inline">
                  {friends.length === 0
                    ? 'Follow classmates on CAMPUS or share your 6-char room code to invite anyone!'
                    : 'No matching friends found.'}
                </p>
              ) : (
                filteredFriends.map(friend => (
                  <div key={friend.id} className="games-invite-row">
                    <div className="games-roster-profile">
                      <AvatarImage
                        src={friend.avatarUrl}
                        alt={friend.displayName}
                        className="games-avatar-img"
                        fallback={<span className="games-avatar-fallback">{db.initialsFor(friend.displayName)}</span>}
                      />
                      <div className="games-roster-copy">
                        <b>{friend.displayName}</b>
                        <small>
                          @{friend.username ?? 'student'}
                          {friend.collegeShortName ? ` · ${friend.collegeShortName}` : ''}
                        </small>
                      </div>
                    </div>

                    {friend.inRoom ? (
                      <span className="games-ready-pill ready">In Room</span>
                    ) : friend.alreadyInvited ? (
                      <span className="games-ready-pill">Invited</span>
                    ) : (
                      <button
                        type="button"
                        className="primary-button games-small-btn"
                        disabled={invitingId === friend.id}
                        onClick={() => void sendInvite(friend.id)}
                      >
                        {invitingId === friend.id ? 'Sending…' : 'Invite'}
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>

            <div className="games-invite-footer">
              <span>Or share code <b>{room.code}</b></span>
              <button type="button" className="secondary-button games-small-btn" onClick={() => void shareRoomLink()}>
                <Globe size={13} /> Share Link
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
