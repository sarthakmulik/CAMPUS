import { Suspense, useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import { lazyWithRetry } from '../../lib/lazyWithRetry'
import {
  ArrowLeft, Award, BookmarkPlus, Check, ChevronRight, Compass, Crosshair, Flame, Gamepad2,
  Globe, KeyRound, Lock, MapPin, Play, Plus, Radio, RefreshCw, Shield, Swords, Trophy, Users, X,
} from 'lucide-react'
import * as db from '../../lib/db'
import {
  getCurrentGpsFix,
  verifyCompulsoryGps,
  type GpsPermissionState,
} from '../../lib/games/geolocation'
import {
  formatSurvivalDuration,
  GAME_MANIFEST,
  isValidRoomCode,
  normalizeRoomCode,
  xpProgressInLevel,
} from '../../lib/games/registry'
import { clearActiveGameSession } from '../../lib/games/sessionStore'
import type { TdLaunchIntent } from '../../features/truth-or-dare/api/tdOnlineTypes'
import type { SkLaunchIntent } from '../../features/skribbl/types'
import type { ImpLaunchIntent } from '../../features/imposter/types'
import type {
  GameArena,
  GameLeaderboardScope,
  GameMatchState,
  GameRoomDetail,
  GameRoomModeKey,
  GamesHomeSummary,
  GamesLeaderboardEntry,
} from '../../lib/games/types'
import CreateRoomModal from './CreateRoomModal'
import GameLobby from './GameLobby'
import GpsRequiredGate from './GpsRequiredGate'
import LiveMatchHud from './LiveMatchHud'
import AvatarImage from '../AvatarImage'
import '../../styles.games.css'

const TacticalMap3D = lazyWithRetry(() => import('./TacticalMap3D'))
const TruthOrDareRoot = lazyWithRetry(() => import('../../features/truth-or-dare/TruthOrDareRoot'))
const SkribblRoot = lazyWithRetry(() => import('../../features/skribbl/SkribblRoot'))
const ImposterRoot = lazyWithRetry(() => import('../../features/imposter/ImposterRoot'))

const LOCAL_TRUTH_OR_DARE_ENTRY: NonNullable<GamesHomeSummary['catalog']>[number] = {
  key: 'truth_or_dare',
  title: 'Truth or Dare',
  tagline: 'Spin the emerald bottle, pick your challenge, pass the turn around the circle.',
  description: '2–12 player social party game with curated campus decks, custom questions, and zero GPS required.',
  category: 'party',
  minPlayers: 2,
  maxPlayers: 12,
  supportsGps: false,
  supports3d: false,
  status: 'live',
  config: { mode: 'pass_play' },
}

const LOCAL_SKRIBBL_ENTRY: NonNullable<GamesHomeSummary['catalog']>[number] = {
  key: 'skribbl',
  title: 'Skribbl Campus',
  tagline: 'Draw fast. Guess faster. Live campus sketching.',
  description: '2–12 player real-time drawing and guessing game powered by PixiJS with public matchmaking, friend rooms & practice.',
  category: 'party',
  minPlayers: 2,
  maxPlayers: 12,
  supportsGps: false,
  supports3d: false,
  status: 'live',
  config: { onlineEnabled: true, supportsPractice: true },
}

const LOCAL_IMPOSTER_ENTRY: NonNullable<GamesHomeSummary['catalog']>[number] = {
  key: 'imposter',
  title: 'Imposter: Campus',
  tagline: 'Give clever clues, catch contradictions, and unmask the hidden Imposter.',
  description: '4–10 player server-authoritative social deduction game with Classic, Campus Chaos, and Quick Match tables.',
  category: 'party',
  minPlayers: 4,
  maxPlayers: 10,
  supportsGps: false,
  supports3d: false,
  status: 'live',
  config: { onlineEnabled: true },
}

type Identity = { id: string; name: string; username: string; initials: string; avatarUrl?: string | null }

type Props = {
  identity: Identity | null
  configured: boolean
  isMember: boolean
  requireAuth: (reason: string, returnTo?: string) => boolean
  notify: (message: string) => void
  onOpenProfile: (profileId: string) => void
  initialRoomCode?: string | null
  onRoomCodeConsumed?: () => void
  pendingTdLaunch?: TdLaunchIntent | null
  onConsumeTdLaunch?: () => void
  pendingSkLaunch?: SkLaunchIntent | null
  onConsumeSkLaunch?: () => void
  pendingImpLaunch?: ImpLaunchIntent | null
  onConsumeImpLaunch?: () => void
  onSharePost?: (body: string) => boolean
  onFullscreenChange?: (active: boolean) => void
}

type GamesTab = 'home' | 'arenas' | 'leaderboards' | 'profile'

const ACHIEVEMENT_ICON: Record<string, typeof Trophy> = {
  compass: Compass,
  crosshair: Crosshair,
  shield: Shield,
  flag: Radio,
  trophy: Trophy,
  flame: Flame,
}

const LEADERBOARD_SCOPES: { key: GameLeaderboardScope; label: string }[] = [
  { key: 'campus', label: 'Campus' },
  { key: 'friends', label: 'Friends' },
  { key: 'global', label: 'Global' },
  { key: 'seasonal', label: 'Season' },
]

export default function GamesShell({
  identity,
  configured,
  isMember,
  requireAuth,
  notify,
  onOpenProfile,
  initialRoomCode,
  onRoomCodeConsumed,
  pendingTdLaunch,
  onConsumeTdLaunch,
  pendingSkLaunch,
  onConsumeSkLaunch,
  pendingImpLaunch,
  onConsumeImpLaunch,
  onSharePost,
  onFullscreenChange,
}: Props) {
  const [tab, setTab] = useState<GamesTab>('home')
  /** Level 1 ('null') shows the multi-game CAMPUS GAMES Hub; Level 2 ('manhunt') opens that game's dedicated view. */
  const [selectedGameKey, setSelectedGameKey] = useState<string | null>(null)
  const [impFullscreen, setImpFullscreen] = useState(false)

  useEffect(() => {
    const active = selectedGameKey === 'imposter' && tab === 'home' && impFullscreen
    onFullscreenChange?.(active)
    return () => {
      onFullscreenChange?.(false)
    }
  }, [selectedGameKey, tab, impFullscreen, onFullscreenChange])

  const [summary, setSummary] = useState<GamesHomeSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [lbScope, setLbScope] = useState<GameLeaderboardScope>('global')
  const [lbRows, setLbRows] = useState<GamesLeaderboardEntry[]>([])
  const [lbLoading, setLbLoading] = useState(false)
  const [lbError, setLbError] = useState<string | null>(null)

  const [selectedArena, setSelectedArena] = useState<GameArena | null>(null)
  const [mapCenter, setMapCenter] = useState<{ lat: number; lng: number }>({ lat: 18.5204, lng: 73.8567 })
  const [mapRadiusM, setMapRadiusM] = useState<number>(450)
  const [saveZoneName, setSaveZoneName] = useState('')
  const [savingZone, setSavingZone] = useState(false)

  const [activeRoom, setActiveRoom] = useState<GameRoomDetail | null>(null)
  const [activeMatchId, setActiveMatchId] = useState<string | null>(null)
  const [initialMatchSnapshot, setInitialMatchSnapshot] = useState<GameMatchState | null>(null)

  const [createOpen, setCreateOpen] = useState(false)
  const [createInitialMode, setCreateInitialMode] = useState<GameRoomModeKey>('classic')
  const [joinOpen, setJoinOpen] = useState(false)
  const [joinCode, setJoinCode] = useState('')
  const [joiningBusy, setJoiningBusy] = useState(false)
  const [respondingInviteId, setRespondingInviteId] = useState<string | null>(null)
  const [gpsGate, setGpsGate] = useState<{
    state: GpsPermissionState
    reason?: string
    onPass?: () => void
  } | null>(null)
  const actionMutexRef = useRef(false)
  const gpsCheckMutexRef = useRef(false)
  const pendingDeepLinkRef = useRef<string | null>(null)
  const minimizedRef = useRef(false)
  const hasLoadedHomeRef = useRef(false)
  const activeRoomRef = useRef<GameRoomDetail | null>(null)
  activeRoomRef.current = activeRoom
  const activeMatchIdRef = useRef<string | null>(null)
  activeMatchIdRef.current = activeMatchId
  const identityId = identity?.id ?? null

  const ensureCompulsoryGps = useCallback(async (onPass: () => void) => {
    if (gpsCheckMutexRef.current) return
    gpsCheckMutexRef.current = true
    try {
      const check = await verifyCompulsoryGps()
      if (check.ok) {
        setGpsGate(null)
        onPass()
      } else {
        setGpsGate({
          state: check.state,
          reason: check.reason,
          onPass,
        })
      }
    } finally {
      gpsCheckMutexRef.current = false
    }
  }, [])

  const loadHome = useCallback(async (opts?: { foreground?: boolean }) => {
    if (!configured || !isMember || !identityId) {
      setLoading(false)
      return
    }
    if (!hasLoadedHomeRef.current || opts?.foreground) {
      setLoading(true)
    }
    setError(null)
    try {
      const res = await db.fetchGamesHome()
      if (res.error) throw new Error(res.error)
      hasLoadedHomeRef.current = true
      setSummary(res)
      if (res.currentRoom && !minimizedRef.current && !activeRoomRef.current && !activeMatchIdRef.current) {
        const roomToResume = res.currentRoom
        void ensureCompulsoryGps(() => {
          setActiveRoom(roomToResume)
          setSelectedGameKey(roomToResume.gameKey || 'manhunt')
          if (roomToResume.status === 'in_progress' && roomToResume.activeMatchId) {
            setActiveMatchId(roomToResume.activeMatchId)
          }
        })
      } else if (!res.currentRoom && !activeRoomRef.current && !activeMatchIdRef.current) {
        minimizedRef.current = false
        clearActiveGameSession()
      }
      if (res.arenas.length > 0) {
        setSelectedArena(prev => prev ?? res.arenas[0])
      }
    } catch (err) {
      if (!hasLoadedHomeRef.current) setError(db.friendlyMessage(err))
    } finally {
      setLoading(false)
    }
  }, [configured, isMember, identityId, ensureCompulsoryGps])

  const handleMinimizeMatch = useCallback(() => {
    minimizedRef.current = true
    setActiveMatchId(null)
    setActiveRoom(null)
    notify('Match still active — tap Resume anytime.')
    void loadHome()
  }, [notify, loadHome])

  const handleFinishedExit = useCallback(() => {
    minimizedRef.current = false
    clearActiveGameSession()
    setActiveMatchId(null)
    setInitialMatchSnapshot(null)
    setActiveRoom(null)
    void loadHome()
  }, [loadHome])

  const handleLobbyRoomUpdated = useCallback(
    (next: GameRoomDetail | null) => {
      setActiveRoom(next)
      if (!next) {
        minimizedRef.current = false
        clearActiveGameSession()
        void loadHome()
      }
    },
    [loadHome],
  )

  const handleMatchStarted = useCallback((matchId: string, initial?: GameMatchState) => {
    minimizedRef.current = false
    setInitialMatchSnapshot(initial ?? null)
    setActiveMatchId(matchId)
  }, [])

  const handleBackFromLobby = useCallback(() => {
    minimizedRef.current = true
    setActiveRoom(null)
    void loadHome()
  }, [loadHome])

  useEffect(() => {
    void loadHome()
  }, [loadHome])

  useEffect(() => {
    if (!configured || !isMember || !identityId) return
    return db.subscribeGameInvites(identityId, () => {
      if (activeRoomRef.current || activeMatchIdRef.current) return
      void loadHome()
    })
  }, [configured, isMember, identityId, loadHome])

  useEffect(() => {
    if (!initialRoomCode || !configured || !isMember || !identity) return
    const raw = initialRoomCode.trim()
    onRoomCodeConsumed?.()
    const isUuid = /^[0-9a-f-]{36}$/i.test(raw)
    const code = normalizeRoomCode(raw)
    if (!isUuid && !isValidRoomCode(code)) return
    pendingDeepLinkRef.current = raw
    void ensureCompulsoryGps(() => {
      const target = pendingDeepLinkRef.current
      pendingDeepLinkRef.current = null
      if (!target) return
      setJoiningBusy(true)
      void db.joinGameRoom(isUuid ? { roomId: target } : { code: normalizeRoomCode(target) })
        .then(room => {
          setActiveRoom(room)
          setSelectedGameKey(room.gameKey || 'manhunt')
          setTab('home')
          notify(`Joined "${room.name}"!`)
        })
        .catch(err => notify(db.friendlyMessage(err)))
        .finally(() => setJoiningBusy(false))
    })
  }, [initialRoomCode, configured, isMember, identity, onRoomCodeConsumed, notify, ensureCompulsoryGps])

  const loadLeaderboard = useCallback(async (scope: GameLeaderboardScope) => {
    if (!configured || !isMember || !identity) return
    setLbLoading(true)
    setLbError(null)
    try {
      const rows = await db.fetchGamesLeaderboard(scope, 30)
      setLbRows(rows)
    } catch (err) {
      setLbError(db.friendlyMessage(err))
    } finally {
      setLbLoading(false)
    }
  }, [configured, isMember, identity, ensureCompulsoryGps])

  useEffect(() => {
    if (tab === 'leaderboards') void loadLeaderboard(lbScope)
  }, [tab, lbScope, loadLeaderboard])

  useEffect(() => {
    if (tab !== 'arenas') return
    if (selectedArena) {
      setMapCenter({ lat: selectedArena.centerLat, lng: selectedArena.centerLng })
      setMapRadiusM(selectedArena.defaultRadiusM)
      return
    }
    void getCurrentGpsFix(6000)
      .then(fix => setMapCenter({ lat: Number(fix.lat.toFixed(6)), lng: Number(fix.lng.toFixed(6)) }))
      .catch(() => undefined)
  }, [tab, selectedArena])

  useEffect(() => {
    if (!pendingTdLaunch || !configured || !isMember || !identity) return
    setSelectedGameKey('truth_or_dare')
    setTab('home')
  }, [pendingTdLaunch, configured, isMember, identity])

  useEffect(() => {
    if (!pendingSkLaunch || !configured || !isMember || !identity) return
    setSelectedGameKey('skribbl')
    setTab('home')
  }, [pendingSkLaunch, configured, isMember, identity])

  useEffect(() => {
    if (!pendingImpLaunch || !configured || !isMember || !identity) return
    setSelectedGameKey('imposter')
    setTab('home')
  }, [pendingImpLaunch, configured, isMember, identity])

  if (selectedGameKey === 'imposter' && tab === 'home') {
    const impCatalogEntry = summary?.catalog?.find(g => g.key === 'imposter')
    const impOnlineEnabled = Boolean(
      configured &&
        isMember &&
        identity &&
        (impCatalogEntry?.config?.onlineEnabled ?? true),
    )
    return (
      <div
        className={`games-page games-page-imposter ${impFullscreen ? 'is-fullscreen' : ''}`}
        data-no-page-swipe="true"
      >
        <Suspense
          fallback={
            <div className="games-stack" aria-busy="true">
              <div className="games-skel games-skel-hero" />
            </div>
          }
        >
          <ImposterRoot
            hostIdentity={identity}
            onlineEnabled={impOnlineEnabled}
            pendingLaunch={pendingImpLaunch}
            onConsumeLaunch={onConsumeImpLaunch}
            notify={notify}
            onSharePost={onSharePost}
            onRefreshHubStats={() => void loadHome()}
            onFullscreenChange={setImpFullscreen}
            onExitToHub={() => {
              setImpFullscreen(false)
              setSelectedGameKey(null)
            }}
          />
        </Suspense>
      </div>
    )
  }

  if (selectedGameKey === 'skribbl' && tab === 'home') {
    const skCatalogEntry = summary?.catalog?.find(g => g.key === 'skribbl')
    const skOnlineEnabled = Boolean(
      configured &&
        isMember &&
        identity &&
        (skCatalogEntry?.config?.onlineEnabled ?? true),
    )
    return (
      <div className="games-page games-page-skribbl" data-no-page-swipe="true">
        <Suspense
          fallback={
            <div className="games-stack" aria-busy="true">
              <div className="games-skel games-skel-hero" />
            </div>
          }
        >
          <SkribblRoot
            hostIdentity={identity}
            onlineEnabled={skOnlineEnabled}
            pendingLaunch={pendingSkLaunch}
            onConsumeLaunch={onConsumeSkLaunch}
            notify={notify}
            onSharePost={onSharePost}
            onRefreshHubStats={() => void loadHome()}
            onExitToHub={() => setSelectedGameKey(null)}
          />
        </Suspense>
      </div>
    )
  }

  if (selectedGameKey === 'truth_or_dare' && tab === 'home') {
    const tdCatalogOnlineEnabled = Boolean(
      configured &&
        isMember &&
        identity &&
        summary?.catalog?.find(g => g.key === 'truth_or_dare')?.config?.onlineEnabled,
    )
    return (
      <div className="games-page games-page-td" data-no-page-swipe="true">
        <Suspense
          fallback={
            <div className="games-stack" aria-busy="true">
              <div className="games-skel games-skel-hero" />
            </div>
          }
        >
          <TruthOrDareRoot
            hostIdentity={identity}
            onlineEnabled={tdCatalogOnlineEnabled}
            pendingLaunch={pendingTdLaunch}
            onConsumeLaunch={onConsumeTdLaunch}
            notify={notify}
            onSharePost={onSharePost}
            onExitToHub={() => setSelectedGameKey(null)}
          />
        </Suspense>
      </div>
    )
  }

  if (!configured) {
    return (
      <div className="games-page">
        <div className="games-card games-empty">
          <Gamepad2 size={26} />
          <h2>CAMPUS Games</h2>
          <p>CAMPUS is offline right now — reconnect for 3D GPS maps, or launch offline Pass &amp; Play below.</p>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
            <button
              type="button"
              className="games-cta-primary"
              onClick={() => {
                setSelectedGameKey('skribbl')
                setTab('home')
              }}
            >
              <Play size={15} /> Practice Skribbl Offline
            </button>
            <button
              type="button"
              className="games-cta-secondary"
              onClick={() => {
                setSelectedGameKey('truth_or_dare')
                setTab('home')
              }}
            >
              <Play size={15} /> Play Truth or Dare (Offline)
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (!isMember || !identity) {
    return (
      <div className="games-page">
        <div className="games-card games-empty">
          <Gamepad2 size={26} />
          <h2>CAMPUS Games</h2>
          <p>Real-world multiplayer GPS games with friends on your campus or anywhere. Sign in to play.</p>
          <button
            type="button"
            className="games-cta-primary"
            onClick={() => requireAuth('enter CAMPUS Games', 'Campus Games')}
          >
            Sign in to Play
          </button>
        </div>
      </div>
    )
  }

  const featured = summary?.catalog.find(g => g.key === 'manhunt') ?? summary?.catalog[0] ?? null
  const rawCatalog = summary?.catalog ?? []
  const withTd = rawCatalog.some(g => g.key === 'truth_or_dare')
    ? rawCatalog
    : (() => {
        const idx = rawCatalog.findIndex(g => g.key === 'manhunt')
        if (idx >= 0) {
          return [
            ...rawCatalog.slice(0, idx + 1),
            LOCAL_TRUTH_OR_DARE_ENTRY,
            ...rawCatalog.slice(idx + 1),
          ]
        }
        return [LOCAL_TRUTH_OR_DARE_ENTRY, ...rawCatalog]
      })()
  const withSk = withTd.some(g => g.key === 'skribbl')
    ? withTd
    : [LOCAL_SKRIBBL_ENTRY, ...withTd]
  const catalogGames = withSk.some(g => g.key === 'imposter')
    ? withSk
    : [LOCAL_IMPOSTER_ENTRY, ...withSk]
  const stats = summary?.stats
  const xpProg = xpProgressInLevel(stats?.xp ?? 0)
  const winRate = stats && stats.gamesPlayed > 0
    ? Math.round((stats.gamesWon / stats.gamesPlayed) * 100)
    : 0
  const pendingInvites = summary?.myInvites ?? []

  const openGameCreateModal = (mode: GameRoomModeKey = 'classic') => {
    void ensureCompulsoryGps(() => {
      setCreateInitialMode(mode)
      setCreateOpen(true)
    })
  }

  const handleOpenGameCard = (gameKey: string, gameStatus: string) => {
    if (gameKey === 'truth_or_dare' || gameKey === 'skribbl' || gameKey === 'imposter') {
      setSelectedGameKey(gameKey)
      setTab('home')
      return
    }
    if (gameStatus !== 'live') {
      notify('This game mode is coming soon — Imposter, Skribbl Campus, Real-World Manhunt & Truth or Dare are live now!')
      return
    }
    void ensureCompulsoryGps(() => {
      setSelectedGameKey(gameKey)
      setTab('home')
    })
  }

  const handleJoinByCode = async (e?: FormEvent) => {
    if (e) e.preventDefault()
    const clean = normalizeRoomCode(joinCode)
    if (!isValidRoomCode(clean)) {
      notify('Enter a valid 6-character room code.')
      return
    }
    void ensureCompulsoryGps(async () => {
      if (actionMutexRef.current) return
      actionMutexRef.current = true
      setJoiningBusy(true)
      try {
        const room = await db.joinGameRoom({ code: clean })
        setActiveRoom(room)
        setSelectedGameKey(room.gameKey || 'manhunt')
        setJoinOpen(false)
        setJoinCode('')
        notify(`Joined "${room.name}"!`)
      } catch (err) {
        notify(db.friendlyMessage(err))
      } finally {
        actionMutexRef.current = false
        setJoiningBusy(false)
      }
    })
  }

  const handleJoinRoomId = (roomId: string) => {
    void ensureCompulsoryGps(async () => {
      if (actionMutexRef.current) return
      actionMutexRef.current = true
      setJoiningBusy(true)
      try {
        const room = await db.joinGameRoom({ roomId })
        setActiveRoom(room)
        setSelectedGameKey(room.gameKey || 'manhunt')
        notify(`Entered "${room.name}".`)
      } catch (err) {
        notify(db.friendlyMessage(err))
      } finally {
        actionMutexRef.current = false
        setJoiningBusy(false)
      }
    })
  }

  const handleRespondInvite = async (inviteId: string, accept: boolean) => {
    if (!accept) {
      if (actionMutexRef.current) return
      actionMutexRef.current = true
      setRespondingInviteId(inviteId)
      try {
        await db.respondGameInvite(inviteId, false)
        notify('Invite declined.')
        void loadHome()
      } catch (err) {
        notify(db.friendlyMessage(err))
      } finally {
        actionMutexRef.current = false
        setRespondingInviteId(null)
      }
      return
    }
    void ensureCompulsoryGps(async () => {
      if (actionMutexRef.current) return
      actionMutexRef.current = true
      setRespondingInviteId(inviteId)
      try {
        const res = await db.respondGameInvite(inviteId, true)
        if (res.room) {
          setActiveRoom(res.room)
          setSelectedGameKey(res.room.gameKey || 'manhunt')
          notify(`Joined "${res.room.name}"!`)
        }
        void loadHome()
      } catch (err) {
        notify(db.friendlyMessage(err))
      } finally {
        actionMutexRef.current = false
        setRespondingInviteId(null)
      }
    })
  }

  const handleSaveCustomArena = async (e: FormEvent) => {
    e.preventDefault()
    if (saveZoneName.trim().length < 2) {
      notify('Give your play zone a name first.')
      return
    }
    setSavingZone(true)
    try {
      const arena = await db.saveCustomGameArena({
        name: saveZoneName.trim(),
        centerLat: mapCenter.lat,
        centerLng: mapCenter.lng,
        radiusM: mapRadiusM,
      })
      setSaveZoneName('')
      setSelectedArena(arena)
      notify(`Saved "${arena.name}".`)
      void loadHome()
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setSavingZone(false)
    }
  }

  return (
    <div className="games-page" data-no-page-swipe="true">
      {/* Arena Header (hidden during full-screen live match) */}
      {!(activeMatchId && tab === 'home') && (
        <header className="games-head">
          <div className="games-head-brand">
            <span className="games-head-emblem" aria-hidden="true">
              <Gamepad2 size={18} />
            </span>
            <div className="games-head-copy">
              <span className="games-eyebrow">CAMPUS GAMES</span>
              <h1 className="games-h1">
                {activeRoom
                  ? 'Game Lobby'
                  : selectedGameKey === 'manhunt'
                    ? 'Real-World Manhunt'
                    : 'Play. Track. Survive.'}
              </h1>
            </div>
          </div>
          <button
            type="button"
            className="games-level-chip"
            onClick={() => setTab('profile')}
            title={`Level ${xpProg.level} · ${stats?.xp ?? 0} XP`}
          >
            <span className="games-level-dot">LVL {xpProg.level}</span>
            <span>{stats?.xp ?? 0} XP</span>
          </button>
        </header>
      )}

      {/* Primary Section Tabs */}
      {!activeMatchId && !activeRoom && (
        <nav className="games-tabs" data-no-page-swipe="true" aria-label="CAMPUS Games navigation">
          <button
            type="button"
            className={`games-tab ${tab === 'home' ? 'on' : ''}`}
            onClick={() => setTab('home')}
          >
            <Gamepad2 size={14} aria-hidden="true" /> Games
          </button>
          <button
            type="button"
            className={`games-tab ${tab === 'leaderboards' ? 'on' : ''}`}
            onClick={() => setTab('leaderboards')}
          >
            <Trophy size={14} aria-hidden="true" /> Leaderboard
          </button>
          <button
            type="button"
            className={`games-tab ${tab === 'arenas' ? 'on' : ''}`}
            onClick={() => setTab('arenas')}
          >
            <MapPin size={14} aria-hidden="true" /> Play Areas
          </button>
          <button
            type="button"
            className={`games-tab ${tab === 'profile' ? 'on' : ''}`}
            onClick={() => setTab('profile')}
          >
            <Award size={14} aria-hidden="true" /> Stats &amp; History
          </button>
        </nav>
      )}

      {loading ? (
        <div className="games-stack" aria-busy="true">
          <div className="games-skel games-skel-hero" />
          <div className="games-skel games-skel-row" />
          <div className="games-skel games-skel-row" />
        </div>
      ) : error ? (
        <div className="games-card games-error-card" role="alert">
          <b>Could not load CAMPUS Games</b>
          <p>{error}</p>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
            <button type="button" className="games-cta-secondary" onClick={() => void loadHome()}>
              <RefreshCw size={14} /> Try again
            </button>
            <button
              type="button"
              className="games-cta-primary"
              onClick={() => {
                setSelectedGameKey('truth_or_dare')
                setTab('home')
              }}
            >
              <Play size={14} /> Play Truth or Dare Offline
            </button>
          </div>
        </div>
      ) : gpsGate ? (
        <GpsRequiredGate
          state={gpsGate.state}
          reason={gpsGate.reason}
          onGranted={() => {
            const cb = gpsGate.onPass
            setGpsGate(null)
            cb?.()
          }}
          onCancel={() => setGpsGate(null)}
        />
      ) : activeMatchId && tab === 'home' ? (
        <LiveMatchHud
          matchId={activeMatchId}
          initialMatch={initialMatchSnapshot}
          currentUserId={identity.id}
          isHost={activeRoom?.hostId === identity.id}
          notify={notify}
          onMinimizeMatch={handleMinimizeMatch}
          onFinishedExit={handleFinishedExit}
        />
      ) : activeRoom && tab === 'home' ? (
        <GameLobby
          room={activeRoom}
          currentUserId={identity.id}
          notify={notify}
          onRoomUpdated={handleLobbyRoomUpdated}
          onMatchStarted={handleMatchStarted}
          onBackHome={handleBackFromLobby}
          onOpenProfile={onOpenProfile}
        />
      ) : tab === 'home' && selectedGameKey === 'manhunt' ? (
        /* LEVEL 2: DEDICATED GAME LANDING PAGE (Real-World Manhunt) */
        <div className="games-stack">
          <div className="games-lobby-topbar">
            <button
              type="button"
              className="games-back-pill"
              onClick={() => setSelectedGameKey(null)}
            >
              <ArrowLeft size={14} /> All Games
            </button>
            <span className="games-badge-live">LIVE 3D GPS ENGINE</span>
          </div>

          {/* Atmospheric Manhunt Hero Card */}
          <section className="games-manhunt-hero" aria-label="Real-World Manhunt overview">
            <div className="games-reticle-bg" aria-hidden="true">
              <Crosshair size={110} />
            </div>
            <div className="games-manhunt-hero-body">
              <span className="games-eyebrow">FEATURED MULTIPLAYER</span>
              <h2>Real-World Manhunt</h2>
              <p>
                Hunters vs Runners with live 3D buildings, turn vectors, shrinking safe zones, and tactical abilities anywhere you play.
              </p>
              <div className="games-featured-actions">
                <button
                  type="button"
                  className="games-cta-primary"
                  onClick={() => openGameCreateModal('classic')}
                >
                  <Play size={15} /> Play Now · Create Room
                </button>
                <button
                  type="button"
                  className="games-cta-secondary"
                  onClick={() => setJoinOpen(v => !v)}
                >
                  <KeyRound size={14} /> Join Code
                </button>
              </div>
            </div>
          </section>

          {joinOpen && (
            <form className="games-card games-join-bar" onSubmit={e => void handleJoinByCode(e)}>
              <input
                type="text"
                inputMode="text"
                autoCapitalize="characters"
                maxLength={6}
                placeholder="6-char code (e.g. MH7Q4K)"
                value={joinCode}
                onChange={e => setJoinCode(normalizeRoomCode(e.target.value))}
              />
              <button
                type="submit"
                className="games-cta-primary games-small-btn"
                disabled={joiningBusy || !isValidRoomCode(joinCode)}
              >
                {joiningBusy ? 'Joining…' : 'Join'}
              </button>
            </form>
          )}

          {/* Game Modes Grid (Reference UI Inspired — Interactive) */}
          <section className="games-section" aria-label="Manhunt game modes">
            <div className="games-section-head">
              <h3>Game Modes</h3>
              <span>Tap a mode to host</span>
            </div>
            <div className="games-modes-row">
              <button
                type="button"
                className="games-card games-mode-tile active"
                onClick={() => openGameCreateModal('classic')}
              >
                <span className="games-mode-icon crimson"><Crosshair size={20} /></span>
                <b>Classic Manhunt</b>
                <small>Hunters tag Runners</small>
              </button>

              <button
                type="button"
                className="games-card games-mode-tile active"
                onClick={() => openGameCreateModal('infection')}
              >
                <span className="games-mode-icon amber"><Flame size={20} /></span>
                <b>Infection Mode</b>
                <small>Captured turn Hunter</small>
              </button>

              <button
                type="button"
                className="games-card games-mode-tile"
                onClick={() => notify('Squad Relay mode arrives in the next game update.')}
              >
                <span className="games-mode-icon cyan"><Swords size={20} /></span>
                <b>Team vs Team</b>
                <small>Coming soon</small>
              </button>
            </div>
          </section>

          {/* Pending Invites & Active Lobbies */}
          {pendingInvites.length > 0 && (
            <section className="games-section" aria-label="Incoming room invites">
              <div className="games-section-head">
                <h3>Room Invites</h3>
                <span>{pendingInvites.length} pending</span>
              </div>
              {pendingInvites.map(inv => (
                <article key={inv.inviteId} className="games-card games-invite-banner">
                  <div className="games-invite-banner-copy">
                    <b>{inv.inviterName} invited you to {inv.roomName}</b>
                    <small>{inv.arenaName} · Code {inv.roomCode}</small>
                  </div>
                  <div className="games-invite-banner-actions">
                    <button
                      type="button"
                      className="games-cta-secondary games-xs-btn"
                      disabled={respondingInviteId === inv.inviteId}
                      onClick={() => void handleRespondInvite(inv.inviteId, false)}
                    >
                      <X size={13} /> Decline
                    </button>
                    <button
                      type="button"
                      className="games-cta-primary games-xs-btn"
                      disabled={respondingInviteId === inv.inviteId}
                      onClick={() => void handleRespondInvite(inv.inviteId, true)}
                    >
                      <Check size={13} /> Join
                    </button>
                  </div>
                </article>
              ))}
            </section>
          )}

          {/* Active Manhunt Rooms & Friends Playing */}
          <div className="games-two-col">
            <section className="games-card" aria-label="Active Manhunt rooms">
              <div className="games-card-head">
                <b><Radio size={14} /> Active Rooms</b>
                <span className="games-muted-pill">{summary?.activeRooms.length ?? 0} live</span>
              </div>
              {summary && summary.activeRooms.length > 0 ? (
                <ul className="games-mini-list">
                  {summary.activeRooms.map(room => (
                    <li key={room.id} className="games-mini-row">
                      <div className="games-mini-copy">
                        <b>{room.name}</b>
                        <small>{room.playerCount}/{room.maxPlayers} · {room.arenaName}</small>
                      </div>
                      <button
                        type="button"
                        className="games-join-pill"
                        disabled={joiningBusy || room.playerCount >= room.maxPlayers}
                        onClick={() => void handleJoinRoomId(room.id)}
                      >
                        {room.playerCount >= room.maxPlayers ? 'Full' : 'Join'}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="games-empty-inline">
                  No open Manhunt rooms right now. Tap Play Now above to create one!
                </p>
              )}
            </section>

            <section className="games-card" aria-label="Friends currently playing">
              <div className="games-card-head">
                <b><Users size={14} /> Friends Playing</b>
                <span className="games-muted-pill">{summary?.friendsCount ?? 0} mutual</span>
              </div>
              {summary && summary.friendsPlaying.length > 0 ? (
                <ul className="games-mini-list">
                  {summary.friendsPlaying.map(f => (
                    <li key={`${f.userId}-${f.roomId}`} className="games-mini-row">
                      <button
                        type="button"
                        className="games-mini-link"
                        onClick={() => onOpenProfile(f.userId)}
                      >
                        <b>{f.displayName}</b>
                        <small>{f.status === 'lobby' ? 'In Lobby' : 'In Match'} · {f.roomCode}</small>
                      </button>
                      {f.status === 'lobby' && (
                        <button
                          type="button"
                          className="games-join-pill"
                          disabled={joiningBusy}
                          onClick={() => void handleJoinRoomId(f.roomId)}
                        >
                          Join
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="games-empty-inline">
                  None of your friends are in a live match yet. Invite classmates once your lobby opens.
                </p>
              )}
            </section>
          </div>

          {/* Real Personal Manhunt Stats Strip */}
          {stats && (
            <section className="games-card" aria-label="Your Manhunt stats">
              <div className="games-card-head">
                <b>Your Game Stats</b>
                <button type="button" className="games-inline-link" onClick={() => setTab('profile')}>
                  View Details <ChevronRight size={13} />
                </button>
              </div>
              <div className="games-stat-strip">
                <div className="games-stat-cell">
                  <b>{stats.gamesPlayed}</b>
                  <span>Played</span>
                </div>
                <div className="games-stat-cell">
                  <b>{stats.gamesWon}</b>
                  <span>Wins</span>
                </div>
                <div className="games-stat-cell">
                  <b>{winRate}%</b>
                  <span>Win Rate</span>
                </div>
                <div className="games-stat-cell">
                  <b>{stats.totalCaptures}</b>
                  <span>Captures</span>
                </div>
              </div>
            </section>
          )}
        </div>
      ) : tab === 'home' ? (
        /* LEVEL 1: MULTI-GAME HUB (Shows all games -> tap Real-World Manhunt to enter!) */
        <div className="games-stack">
          {/* Current Joined Room Quick Resume Banner */}
          {summary?.currentRoom && (
            <section className="games-card games-resume-card" aria-label="Your active room">
              <div>
                <span className="games-eyebrow">ACTIVE SESSION</span>
                <b>{summary.currentRoom.name} ({summary.currentRoom.code})</b>
                <small>
                  {summary.currentRoom.playerCount}/{summary.currentRoom.maxPlayers} players · {summary.currentRoom.arenaName}
                </small>
              </div>
              <button
                type="button"
                className="games-cta-primary games-small-btn"
                onClick={() => {
                  const room = summary.currentRoom
                  if (!room) return
                  minimizedRef.current = false
                  void ensureCompulsoryGps(() => {
                    setActiveRoom(room)
                    setSelectedGameKey(room.gameKey || 'manhunt')
                    if (room.status === 'in_progress' && room.activeMatchId) {
                      setActiveMatchId(room.activeMatchId)
                    }
                  })
                }}
              >
                Resume
              </button>
            </section>
          )}

          {/* Pending Room Invites */}
          {pendingInvites.length > 0 && (
            <section className="games-section" aria-label="Incoming game invites">
              <div className="games-section-head">
                <h3>Friend Invites</h3>
                <span>{pendingInvites.length} open</span>
              </div>
              {pendingInvites.map(inv => (
                <article key={inv.inviteId} className="games-card games-invite-banner">
                  <div className="games-invite-banner-copy">
                    <b>{inv.inviterName} invited you to {inv.roomName}</b>
                    <small>{inv.arenaName} · Code {inv.roomCode}</small>
                  </div>
                  <div className="games-invite-banner-actions">
                    <button
                      type="button"
                      className="games-cta-secondary games-xs-btn"
                      disabled={respondingInviteId === inv.inviteId}
                      onClick={() => void handleRespondInvite(inv.inviteId, false)}
                    >
                      Decline
                    </button>
                    <button
                      type="button"
                      className="games-cta-primary games-xs-btn"
                      disabled={respondingInviteId === inv.inviteId}
                      onClick={() => void handleRespondInvite(inv.inviteId, true)}
                    >
                      Accept
                    </button>
                  </div>
                </article>
              ))}
            </section>
          )}

          {/* Featured Game Entry Banner */}
          {featured && (
            <section
              className="games-manhunt-hero"
              aria-label="Featured game"
              onClick={() => handleOpenGameCard(featured.key, featured.status)}
              style={{ cursor: 'pointer' }}
            >
              <div className="games-reticle-bg" aria-hidden="true">
                <Crosshair size={115} />
              </div>
              <div className="games-manhunt-hero-body">
                <div className="games-featured-top">
                  <span className="games-badge-live">FEATURED · LIVE</span>
                  <span className="games-featured-meta">
                    {featured.minPlayers}–{featured.maxPlayers} players · 3D Map · Play Anywhere
                  </span>
                </div>
                <h2>{featured.title}</h2>
                <p>{featured.tagline}</p>
                <div className="games-featured-actions" onClick={e => e.stopPropagation()}>
                  <button
                    type="button"
                    className="games-cta-primary"
                    onClick={() => handleOpenGameCard(featured.key, featured.status)}
                  >
                    <Play size={15} /> Enter {featured.title}
                  </button>
                  <button
                    type="button"
                    className="games-cta-secondary"
                    onClick={() => setJoinOpen(v => !v)}
                  >
                    <KeyRound size={14} /> Join Code
                  </button>
                </div>
              </div>
            </section>
          )}

          {joinOpen && (
            <form className="games-card games-join-bar" onSubmit={e => void handleJoinByCode(e)}>
              <input
                type="text"
                inputMode="text"
                autoCapitalize="characters"
                maxLength={6}
                placeholder="Enter 6-char room code"
                value={joinCode}
                onChange={e => setJoinCode(normalizeRoomCode(e.target.value))}
              />
              <button
                type="submit"
                className="games-cta-primary games-small-btn"
                disabled={joiningBusy || !isValidRoomCode(joinCode)}
              >
                {joiningBusy ? 'Joining…' : 'Join'}
              </button>
            </form>
          )}

          {/* Multi-Game Library Grid (Expandable for all upcoming CAMPUS games) */}
          <section className="games-section" aria-label="All CAMPUS Games">
            <div className="games-section-head">
              <h3>All Games</h3>
              <span>{catalogGames.length} titles</span>
            </div>
            <div className="games-catalog-grid">
              {catalogGames.map(game => {
                const gm = GAME_MANIFEST[game.key]
                const isLive = game.status === 'live'
                return (
                  <button
                    key={game.key}
                    type="button"
                    className={`games-card games-catalog-card ${isLive ? 'live' : ''}`}
                    style={{ '--gm-accent': gm?.accent ?? '#7c3aed' } as CSSProperties}
                    onClick={() => handleOpenGameCard(game.key, game.status)}
                  >
                    <div className="games-catalog-top">
                      <span className="games-catalog-tag">{gm?.badge ?? game.category}</span>
                      {isLive ? (
                        <span className="games-badge-live">PLAYABLE</span>
                      ) : (
                        <span className="games-soon-pill">
                          <Lock size={11} aria-hidden="true" /> Coming Soon
                        </span>
                      )}
                    </div>
                    <b>{game.title}</b>
                    <p>{game.tagline}</p>
                    <div className="games-catalog-foot">
                      <small>
                        {game.minPlayers}–{game.maxPlayers} players ·{' '}
                        {game.supportsGps
                          ? `GPS${game.supports3d ? ' + 3D Map' : ''}`
                          : game.key === 'skribbl'
                            ? 'Live Canvas'
                            : game.key === 'imposter'
                              ? 'Social Deduction'
                              : 'Pass & Play'}
                      </small>
                      {isLive && <ChevronRight size={16} />}
                    </div>
                  </button>
                )
              })}
            </div>
          </section>

          {/* Live Active Rooms (100% Real DB Rooms Only) */}
          <section className="games-card" aria-label="Active open rooms">
            <div className="games-card-head">
              <b><Radio size={14} /> Active Rooms</b>
              <span className="games-muted-pill">{summary?.activeRooms.length ?? 0} open</span>
            </div>
            {summary && summary.activeRooms.length > 0 ? (
              <ul className="games-mini-list">
                {summary.activeRooms.map(room => (
                  <li key={room.id} className="games-mini-row">
                    <div className="games-mini-copy">
                      <b>{room.name}</b>
                      <small>{room.playerCount}/{room.maxPlayers} players · {room.arenaName} · Host {room.hostName}</small>
                    </div>
                    <button
                      type="button"
                      className="games-join-pill"
                      disabled={joiningBusy || room.playerCount >= room.maxPlayers}
                      onClick={() => void handleJoinRoomId(room.id)}
                    >
                      {room.playerCount >= room.maxPlayers ? 'Full' : 'Join'}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="games-empty-inline">
                No active rooms right now — open <b>Real-World Manhunt</b> above to start the first room!
              </p>
            )}
          </section>

          {/* Personal Real Stats Overview */}
          {stats && (
            <section className="games-card games-stat-strip" aria-label="Your gaming snapshot">
              <div className="games-stat-cell">
                <b>{stats.gamesPlayed}</b>
                <span>Games</span>
              </div>
              <div className="games-stat-cell">
                <b>{stats.gamesWon}</b>
                <span>Wins</span>
              </div>
              <div className="games-stat-cell">
                <b>{stats.totalCaptures}</b>
                <span>Captures</span>
              </div>
              <div className="games-stat-cell">
                <b>{winRate}%</b>
                <span>Win Rate</span>
              </div>
            </section>
          )}
        </div>
      ) : tab === 'arenas' ? (
        <div className="games-stack">
          <section className="games-card games-anywhere-card">
            <div className="games-anywhere-icon" aria-hidden="true">
              <Globe size={20} />
            </div>
            <div className="games-anywhere-copy">
              <b>Play Anywhere · Interactive 3D Zone Builder</b>
              <p>
                Tap the map or snap to your live GPS to pick any real-world play boundary. Save frequent spots or launch a Manhunt room directly from here.
              </p>
            </div>
          </section>

          <section className="games-card" aria-label="Interactive 3D play area preview">
            <div className="games-card-head">
              <b><MapPin size={14} /> {selectedArena ? selectedArena.name : 'Custom Play Boundary'}</b>
              <button
                type="button"
                className="games-cta-primary games-xs-btn"
                onClick={() => {
                  if (!selectedArena) {
                    setSelectedArena({
                      id: '',
                      campusId: null,
                      name: saveZoneName.trim() || 'Live GPS Play Zone',
                      locality: 'Play Anywhere',
                      city: '',
                      centerLat: mapCenter.lat,
                      centerLng: mapCenter.lng,
                      defaultRadiusM: mapRadiusM,
                      safetyNotes: 'Stay inside pedestrian areas.',
                      isPreset: false,
                    })
                  }
                  openGameCreateModal('classic')
                }}
              >
                <Plus size={13} /> Host Match Here
              </button>
            </div>

            <Suspense fallback={<div className="games-skel games-skel-map" />}>
              <TacticalMap3D
                centerLat={mapCenter.lat}
                centerLng={mapCenter.lng}
                boundaryRadiusM={mapRadiusM}
                height={270}
                editableCenter
                onCenterChange={(lat, lng) => {
                  setSelectedArena(null)
                  setMapCenter({ lat, lng })
                }}
                onMapError={msg => notify(msg)}
              />
            </Suspense>

            <label className="games-field" style={{ marginTop: 10 }}>
              <span>Zone Radius ({mapRadiusM} m)</span>
              <input
                type="range"
                min={150}
                max={3000}
                step={50}
                value={mapRadiusM}
                onChange={e => setMapRadiusM(Number(e.target.value))}
              />
            </label>

            <form className="games-join-bar" style={{ marginTop: 8 }} onSubmit={e => void handleSaveCustomArena(e)}>
              <input
                type="text"
                maxLength={60}
                placeholder="Save this location (e.g. Main Lawn)"
                value={saveZoneName}
                onChange={e => setSaveZoneName(e.target.value)}
              />
              <button
                type="submit"
                className="games-cta-secondary games-small-btn"
                disabled={savingZone || saveZoneName.trim().length < 2}
              >
                <BookmarkPlus size={14} /> {savingZone ? 'Saving…' : 'Save Zone'}
              </button>
            </form>
          </section>

          <section className="games-section" aria-label="Saved play zones">
            <div className="games-section-head">
              <h3>Saved Play Zones</h3>
              <span>{summary?.arenas.length ?? 0} saved</span>
            </div>
            {summary && summary.arenas.length > 0 ? (
              <div className="games-arena-list">
                {summary.arenas.map(arena => {
                  const active = selectedArena?.id === arena.id
                  return (
                    <button
                      key={arena.id}
                      type="button"
                      className={`games-card games-arena-card ${active ? 'selected' : ''}`}
                      onClick={() => setSelectedArena(arena)}
                    >
                      <div className="games-arena-head">
                        <b>{arena.name}</b>
                        <span>{arena.defaultRadiusM}m radius</span>
                      </div>
                      <p>{arena.safetyNotes}</p>
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="games-card">
                <p className="games-empty-inline">
                  No saved custom zones yet. Drop a pin on the 3D map above to save your favorite park or campus ground!
                </p>
              </div>
            )}
          </section>
        </div>
      ) : tab === 'leaderboards' ? (
        <div className="games-stack">
          <div className="games-lb-scopes" role="tablist" aria-label="Leaderboard scope">
            {LEADERBOARD_SCOPES.map(item => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={lbScope === item.key}
                className={`games-scope-pill ${lbScope === item.key ? 'on' : ''}`}
                onClick={() => setLbScope(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>

          {lbLoading ? (
            <div className="games-stack">
              {[0, 1, 2].map(i => <div key={i} className="games-skel games-skel-row" />)}
            </div>
          ) : lbError ? (
            <div className="games-card games-error-card" role="alert">
              <b>Leaderboard unavailable</b>
              <p>{lbError}</p>
              <button type="button" className="games-cta-secondary" onClick={() => void loadLeaderboard(lbScope)}>
                Retry
              </button>
            </div>
          ) : lbRows.length === 0 ? (
            <div className="games-card games-empty-inline-card">
              <Trophy size={24} />
              <b>No players ranked yet</b>
              <p>Complete your first live match in {LEADERBOARD_SCOPES.find(s => s.key === lbScope)?.label} to claim Rank #1.</p>
            </div>
          ) : (
            <div className="games-lb-list">
              {lbRows.map(row => (
                <button
                  key={row.userId}
                  type="button"
                  className={`games-card games-lb-row ${row.userId === identity.id ? 'me' : ''}`}
                  onClick={() => onOpenProfile(row.userId)}
                >
                  <span className={`games-lb-rank rank-${row.rankPosition}`}>#{row.rankPosition}</span>
                  <AvatarImage
                    src={row.avatarUrl}
                    alt={row.displayName}
                    className="games-avatar-img"
                    fallback={<span className="games-avatar-fallback">{db.initialsFor(row.displayName)}</span>}
                  />
                  <div className="games-lb-info">
                    <b>{row.displayName}{row.userId === identity.id ? ' (You)' : ''}</b>
                    <small>
                      LVL {row.level} · {row.gamesWon} Wins / {row.gamesPlayed} Games
                      {row.collegeShortName ? ` · ${row.collegeShortName}` : ''}
                    </small>
                  </div>
                  <span className="games-lb-xp">{lbScope === 'seasonal' ? row.seasonXp : row.xp} XP</span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        /* Player Gaming Profile, Real Stats & Real Match History */
        <div className="games-stack">
          <section className="games-card games-xp-card" aria-label="Level and XP">
            <div className="games-xp-top">
              <div className="games-profile-id-row">
                <AvatarImage
                  src={identity.avatarUrl}
                  alt={identity.name}
                  className="games-avatar-img games-avatar-fallback lg"
                  fallback={<span className="games-avatar-fallback lg">{identity.initials}</span>}
                />
                <div>
                  <b>{identity.name}</b>
                  <span>@{identity.username} · Level {xpProg.level}</span>
                </div>
              </div>
              <span className="games-xp-total">{stats?.xp ?? 0} XP</span>
            </div>
            <div className="games-xp-track" role="progressbar" aria-valuemin={0} aria-valuemax={xpProg.needed} aria-valuenow={xpProg.current}>
              <span style={{ width: `${Math.round(xpProg.ratio * 100)}%` }} />
            </div>
            <small className="games-xp-sub">{xpProg.current} / {xpProg.needed} XP to Level {xpProg.level + 1}</small>
          </section>

          <section className="games-stats-grid" aria-label="Detailed game statistics">
            <div className="games-card games-stat-box"><b>{stats?.gamesPlayed ?? 0}</b><span>Games Played</span></div>
            <div className="games-card games-stat-box"><b>{stats?.gamesWon ?? 0}</b><span>Wins</span></div>
            <div className="games-card games-stat-box"><b>{stats?.totalCaptures ?? 0}</b><span>Captures</span></div>
            <div className="games-card games-stat-box"><b>{stats?.totalEscapes ?? 0}</b><span>Escapes</span></div>
            <div className="games-card games-stat-box"><b>{stats?.hunterWins ?? 0}</b><span>Hunter Wins</span></div>
            <div className="games-card games-stat-box"><b>{stats?.runnerWins ?? 0}</b><span>Runner Wins</span></div>
            <div className="games-card games-stat-box"><b>{stats?.objectivesCompleted ?? 0}</b><span>Objectives</span></div>
            <div className="games-card games-stat-box"><b>{formatSurvivalDuration(stats?.totalSurvivalSec ?? 0)}</b><span>Survived</span></div>
          </section>

          <section className="games-section" aria-label="Game achievements">
            <div className="games-section-head">
              <h3>Achievements</h3>
              <span>
                {(summary?.achievements ?? []).filter(a => a.earnedAt).length} / {(summary?.achievements ?? []).length} unlocked
              </span>
            </div>
            <div className="games-ach-list">
              {(summary?.achievements ?? []).map(ach => {
                const Icon = ACHIEVEMENT_ICON[ach.icon] ?? Trophy
                return (
                  <article key={ach.key} className={`games-card games-ach-row ${ach.earnedAt ? 'earned' : ''}`}>
                    <span className="games-ach-icon" aria-hidden="true">
                      <Icon size={17} />
                    </span>
                    <div className="games-ach-copy">
                      <b>{ach.title}</b>
                      <p>{ach.description}</p>
                    </div>
                    <span className="games-ach-xp">+{ach.xpReward} XP</span>
                  </article>
                )
              })}
            </div>
          </section>

          <section className="games-card" aria-label="Recent matches">
            <div className="games-card-head">
              <b>Match History</b>
              <span className="games-muted-pill">{summary?.recentMatches.length ?? 0}</span>
            </div>
            {summary && summary.recentMatches.length > 0 ? (
              <ul className="games-mini-list">
                {summary.recentMatches.map(m => (
                  <li key={m.matchId} className="games-mini-row">
                    <div className="games-mini-copy">
                      <b>
                        {m.arenaName} · <span className={`games-role-tag ${m.role}`}>{m.role}</span>
                      </b>
                      <small>{m.won ? 'Victory' : 'Completed'} · {db.relativeTime(m.endedAt)}</small>
                    </div>
                    <span className="games-lb-xp">+{m.xpEarned} XP</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="games-empty-inline">
                No completed matches yet. Every finished Manhunt match and XP reward will be recorded here automatically.
              </p>
            )}
          </section>
        </div>
      )}

      {createOpen && (
        <CreateRoomModal
          arenas={summary?.arenas ?? []}
          defaultArena={selectedArena}
          initialMode={createInitialMode}
          onClose={() => setCreateOpen(false)}
          onCreated={room => {
            setCreateOpen(false)
            setActiveRoom(room)
            setSelectedGameKey(room.gameKey || 'manhunt')
            setTab('home')
            notify(`Room "${room.name}" ready — code ${room.code}`)
          }}
          notify={notify}
        />
      )}
    </div>
  )
}
