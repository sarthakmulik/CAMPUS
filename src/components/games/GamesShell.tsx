import { lazy, Suspense, useCallback, useEffect, useState, type CSSProperties, type FormEvent } from 'react'
import {
  Award, Check, Compass, Crosshair, Flame, Gamepad2, Globe, KeyRound, Lock, MapPin, Plus, Radio,
  RefreshCw, Shield, Trophy, Users, X,
} from 'lucide-react'
import * as db from '../../lib/db'
import {
  formatSurvivalDuration,
  GAME_MANIFEST,
  isValidRoomCode,
  normalizeRoomCode,
  xpProgressInLevel,
} from '../../lib/games/registry'
import type {
  GameArena,
  GameCatalogEntry,
  GameLeaderboardScope,
  GameMatchState,
  GameRoomDetail,
  GamesHomeSummary,
  GamesLeaderboardEntry,
} from '../../lib/games/types'
import CreateRoomModal from './CreateRoomModal'
import GameLobby from './GameLobby'
import LiveMatchHud from './LiveMatchHud'
import '../../styles.games.css'

const TacticalMap3D = lazy(() => import('./TacticalMap3D'))

type Identity = { id: string; name: string; username: string; initials: string }

type Props = {
  identity: Identity | null
  configured: boolean
  isMember: boolean
  requireAuth: (reason: string, returnTo?: string) => boolean
  notify: (message: string) => void
  onOpenProfile: (profileId: string) => void
  initialRoomCode?: string | null
  onRoomCodeConsumed?: () => void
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
  { key: 'friends', label: 'Friends' },
  { key: 'campus', label: 'My Campus' },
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
}: Props) {
  const [tab, setTab] = useState<GamesTab>('home')
  const [summary, setSummary] = useState<GamesHomeSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [lbScope, setLbScope] = useState<GameLeaderboardScope>('friends')
  const [lbRows, setLbRows] = useState<GamesLeaderboardEntry[]>([])
  const [lbLoading, setLbLoading] = useState(false)
  const [lbError, setLbError] = useState<string | null>(null)

  const [selectedGame, setSelectedGame] = useState<GameCatalogEntry | null>(null)
  const [selectedArena, setSelectedArena] = useState<GameArena | null>(null)

  const [activeRoom, setActiveRoom] = useState<GameRoomDetail | null>(null)
  const [activeMatchId, setActiveMatchId] = useState<string | null>(null)
  const [initialMatchSnapshot, setInitialMatchSnapshot] = useState<GameMatchState | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [joinOpen, setJoinOpen] = useState(false)
  const [joinCode, setJoinCode] = useState('')
  const [joiningBusy, setJoiningBusy] = useState(false)
  const [respondingInviteId, setRespondingInviteId] = useState<string | null>(null)

  const loadHome = useCallback(async () => {
    if (!configured || !isMember || !identity) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await db.fetchGamesHome()
      if (res.error) throw new Error(res.error)
      setSummary(res)
      if (res.currentRoom) {
        setActiveRoom(res.currentRoom)
        if (res.currentRoom.status === 'in_progress' && res.currentRoom.activeMatchId) {
          setActiveMatchId(res.currentRoom.activeMatchId)
        }
      }
      setSelectedGame(prev => prev ?? (res.catalog.find(g => g.status === 'live') ?? res.catalog[0] ?? null))
      setSelectedArena(prev => prev ?? (res.arenas[0] ?? null))
    } catch (err) {
      setError(db.friendlyMessage(err))
    } finally {
      setLoading(false)
    }
  }, [configured, isMember, identity])

  useEffect(() => {
    void loadHome()
  }, [loadHome])

  useEffect(() => {
    if (!configured || !isMember || !identity) return
    return db.subscribeGameInvites(identity.id, () => {
      void loadHome()
    })
  }, [configured, isMember, identity, loadHome])

  useEffect(() => {
    if (!initialRoomCode || !configured || !isMember || !identity) return
    const raw = initialRoomCode.trim()
    onRoomCodeConsumed?.()
    const isUuid = /^[0-9a-f-]{36}$/i.test(raw)
    const code = normalizeRoomCode(raw)
    if (!isUuid && !isValidRoomCode(code)) return
    setJoiningBusy(true)
    void db.joinGameRoom(isUuid ? { roomId: raw } : { code })
      .then(room => {
        setActiveRoom(room)
        setTab('home')
        notify(`Joined "${room.name}"!`)
      })
      .catch(err => notify(db.friendlyMessage(err)))
      .finally(() => setJoiningBusy(false))
  }, [initialRoomCode, configured, isMember, identity, onRoomCodeConsumed, notify])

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
  }, [configured, isMember, identity])

  useEffect(() => {
    if (tab === 'leaderboards') void loadLeaderboard(lbScope)
  }, [tab, lbScope, loadLeaderboard])

  if (!configured) {
    return (
      <div className="games-page">
        <div className="games-empty">
          <Gamepad2 size={24} />
          <h2>CAMPUS Games</h2>
          <p>CAMPUS is offline right now — reconnect to enter multiplayer rooms and maps.</p>
        </div>
      </div>
    )
  }

  if (!isMember || !identity) {
    return (
      <div className="games-page">
        <div className="games-empty">
          <Gamepad2 size={24} />
          <h2>CAMPUS Games</h2>
          <p>Real-world GPS Manhunt and live campus games with your friends. Sign in to join rooms and track your stats.</p>
          <button
            type="button"
            className="primary-button"
            onClick={() => requireAuth('enter CAMPUS Games', 'Campus Games')}
          >
            Sign in to play
          </button>
        </div>
      </div>
    )
  }

  const featured = summary?.catalog.find(g => g.key === 'manhunt') ?? summary?.catalog[0] ?? null
  const upcomingGames = (summary?.catalog ?? []).filter(g => g.key !== featured?.key)
  const stats = summary?.stats
  const xpProg = xpProgressInLevel(stats?.xp ?? 0)
  const manifest = featured ? GAME_MANIFEST[featured.key] : GAME_MANIFEST.manhunt

  const handleJoinByCode = async (e?: FormEvent) => {
    if (e) e.preventDefault()
    const clean = normalizeRoomCode(joinCode)
    if (!isValidRoomCode(clean)) {
      notify('Enter a valid 6-character room code.')
      return
    }
    setJoiningBusy(true)
    try {
      const room = await db.joinGameRoom({ code: clean })
      setActiveRoom(room)
      setJoinOpen(false)
      setJoinCode('')
      notify(`Joined "${room.name}"!`)
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setJoiningBusy(false)
    }
  }

  const handleJoinRoomId = async (roomId: string) => {
    setJoiningBusy(true)
    try {
      const room = await db.joinGameRoom({ roomId })
      setActiveRoom(room)
      notify(`Entered "${room.name}".`)
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setJoiningBusy(false)
    }
  }

  const handleRespondInvite = async (inviteId: string, accept: boolean) => {
    setRespondingInviteId(inviteId)
    try {
      const res = await db.respondGameInvite(inviteId, accept)
      if (accept && res.room) {
        setActiveRoom(res.room)
        notify(`Joined "${res.room.name}"!`)
      } else {
        notify('Invite declined.')
      }
      void loadHome()
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setRespondingInviteId(null)
    }
  }

  const pendingInvites = summary?.myInvites ?? []

  return (
    <div className="games-page">
      {/* Crisp Games Header */}
      <header className="games-head">
        <div className="games-head-copy">
          <span className="games-eyebrow">CAMPUS GAMES</span>
          <h1 className="games-h1">Field &amp; Tactical Play</h1>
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

      {/* Expandable Games Section Sub-Navigation */}
      <nav className="games-tabs" data-no-page-swipe="true" aria-label="CAMPUS Games sections">
        <button
          type="button"
          className={`games-tab ${tab === 'home' ? 'on' : ''}`}
          onClick={() => setTab('home')}
        >
          <Gamepad2 size={14} aria-hidden="true" /> Games Home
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
          className={`games-tab ${tab === 'leaderboards' ? 'on' : ''}`}
          onClick={() => setTab('leaderboards')}
        >
          <Trophy size={14} aria-hidden="true" /> Leaderboards
        </button>
        <button
          type="button"
          className={`games-tab ${tab === 'profile' ? 'on' : ''}`}
          onClick={() => setTab('profile')}
        >
          <Award size={14} aria-hidden="true" /> Profile &amp; Stats
        </button>
      </nav>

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
          <button type="button" className="secondary-button" onClick={() => void loadHome()}>
            <RefreshCw size={14} /> Try again
          </button>
        </div>
      ) : activeMatchId && tab === 'home' ? (
        <LiveMatchHud
          matchId={activeMatchId}
          initialMatch={initialMatchSnapshot}
          currentUserId={identity.id}
          isHost={activeRoom?.hostId === identity.id}
          notify={notify}
          onFinishedExit={() => {
            setActiveMatchId(null)
            setInitialMatchSnapshot(null)
            setActiveRoom(null)
            void loadHome()
          }}
        />
      ) : activeRoom && tab === 'home' ? (
        <GameLobby
          room={activeRoom}
          currentUserId={identity.id}
          notify={notify}
          onRoomUpdated={next => {
            setActiveRoom(next)
            if (!next) void loadHome()
          }}
          onMatchStarted={(matchId, initial) => {
            setInitialMatchSnapshot(initial ?? null)
            setActiveMatchId(matchId)
          }}
          onBackHome={() => {
            setActiveRoom(null)
            void loadHome()
          }}
          onOpenProfile={onOpenProfile}
        />
      ) : tab === 'home' ? (
        <div className="games-stack">
          {/* Current Joined Room Quick Resume Banner */}
          {summary?.currentRoom && (
            <section className="games-card games-resume-card" aria-label="Your active room">
              <div>
                <span className="games-eyebrow">YOU ARE IN A ROOM</span>
                <b>{summary.currentRoom.name} ({summary.currentRoom.code})</b>
                <small>
                  {summary.currentRoom.playerCount}/{summary.currentRoom.maxPlayers} players · {summary.currentRoom.arenaName}
                </small>
              </div>
              <button
                type="button"
                className="primary-button games-small-btn"
                onClick={() => setActiveRoom(summary.currentRoom ?? null)}
              >
                Resume Lobby
              </button>
            </section>
          )}

          {/* Pending Friend Invites */}
          {pendingInvites.length > 0 && (
            <section className="games-section" aria-label="Incoming room invites">
              <div className="games-section-head">
                <h3>Room Invites</h3>
                <span>{pendingInvites.length} waiting</span>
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
                      className="secondary-button games-small-btn"
                      disabled={respondingInviteId === inv.inviteId}
                      onClick={() => void handleRespondInvite(inv.inviteId, false)}
                    >
                      <X size={13} /> Decline
                    </button>
                    <button
                      type="button"
                      className="primary-button games-small-btn"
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

          {/* Featured Primary Game: Real-World Manhunt */}
          {featured && (
            <section className="games-featured" aria-label="Featured game">
              <div className="games-featured-top">
                <span className="games-badge-live">LIVE ENGINE</span>
                <span className="games-featured-meta">
                  {featured.minPlayers}–{featured.maxPlayers} players · 3D Map · Play Anywhere
                </span>
              </div>
              <h2 className="games-featured-title">{featured.title}</h2>
              <p className="games-featured-desc">{featured.description}</p>
              {manifest && (
                <ul className="games-highlights">
                  {manifest.highlights.map(item => (
                    <li key={item}>
                      <Compass size={13} aria-hidden="true" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="games-featured-actions">
                <button
                  type="button"
                  className="primary-button games-action-btn"
                  onClick={() => setCreateOpen(true)}
                >
                  <Plus size={15} /> Create Room
                </button>
                <button
                  type="button"
                  className="secondary-button games-action-btn"
                  onClick={() => setJoinOpen(v => !v)}
                >
                  <KeyRound size={14} /> Join by Code
                </button>
                <button
                  type="button"
                  className="games-ghost-btn"
                  onClick={() => setTab('arenas')}
                >
                  Browse Play Areas
                </button>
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
                placeholder="Enter 6-char room code (e.g. MH7Q4K)"
                value={joinCode}
                onChange={e => setJoinCode(normalizeRoomCode(e.target.value))}
              />
              <button
                type="submit"
                className="primary-button games-small-btn"
                disabled={joiningBusy || !isValidRoomCode(joinCode)}
              >
                {joiningBusy ? 'Joining…' : 'Join Lobby'}
              </button>
            </form>
          )}

          {/* Quick Live Overview Grid: Friends Playing & Active Rooms */}
          <div className="games-two-col">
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
                          className="secondary-button games-xs-btn"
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
                  No friends are in a room right now. Create a lobby and invite friends directly!
                </p>
              )}
            </section>

            <section className="games-card" aria-label="Active game rooms">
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
                        <small>{room.playerCount}/{room.maxPlayers} · {room.arenaName}</small>
                      </div>
                      <button
                        type="button"
                        className="secondary-button games-xs-btn"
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
                  No open lobbies right now — create a private, friends-only, or public campus room above.
                </p>
              )}
            </section>
          </div>

          {/* Personal Quick Telemetry Strip */}
          {stats && (
            <section className="games-card games-stat-strip" aria-label="Your gaming snapshot">
              <div className="games-stat-cell">
                <b>{stats.gamesPlayed}</b>
                <span>Matches</span>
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
                <b>{formatSurvivalDuration(stats.totalSurvivalSec)}</b>
                <span>Survived</span>
              </div>
            </section>
          )}

          {/* Expandable Game Catalog */}
          <section className="games-section" aria-label="Game modes catalog">
            <div className="games-section-head">
              <h3>Platform Modes &amp; Roadmap</h3>
              <span>Expandable GPS Engine</span>
            </div>
            <div className="games-catalog-grid">
              {upcomingGames.map(game => {
                const gm = GAME_MANIFEST[game.key]
                return (
                  <article
                    key={game.key}
                    className="games-card games-catalog-card"
                    style={{ '--gm-accent': gm?.accent ?? 'var(--brand)' } as CSSProperties}
                  >
                    <div className="games-catalog-top">
                      <span className="games-catalog-tag">{gm?.badge ?? game.category}</span>
                      <span className="games-soon-pill">
                        <Lock size={11} aria-hidden="true" /> Upcoming
                      </span>
                    </div>
                    <b>{game.title}</b>
                    <p>{game.tagline}</p>
                    <small>{game.minPlayers}–{game.maxPlayers} players · GPS {game.supports3d ? '+ 3D Map' : ''}</small>
                  </article>
                )
              })}
            </div>
          </section>
        </div>
      ) : tab === 'arenas' ? (
        <div className="games-stack">
          <section className="games-card games-anywhere-card">
            <div className="games-anywhere-icon" aria-hidden="true">
              <Globe size={20} />
            </div>
            <div className="games-anywhere-copy">
              <b>Play Anywhere Mode Enabled</b>
              <p>
                Drop a play boundary anywhere using GPS or tap any ground below to inspect 3D buildings and safe boundaries before launching your room.
              </p>
            </div>
          </section>

          {selectedArena && (
            <section className="games-card" aria-label="Interactive 3D play area preview">
              <div className="games-card-head">
                <b><MapPin size={14} /> {selectedArena.name} · 3D Map</b>
                <button
                  type="button"
                  className="primary-button games-xs-btn"
                  onClick={() => setCreateOpen(true)}
                >
                  Create Room Here
                </button>
              </div>
              <Suspense fallback={<div className="games-skel games-skel-map" />}>
                <TacticalMap3D
                  centerLat={selectedArena.centerLat}
                  centerLng={selectedArena.centerLng}
                  boundaryRadiusM={selectedArena.defaultRadiusM}
                  height={250}
                  editableCenter
                  onCenterChange={(lat, lng) => {
                    setSelectedArena(prev =>
                      prev
                        ? { ...prev, id: '', name: 'Custom Selected Pin', locality: 'Custom GPS', centerLat: lat, centerLng: lng, isPreset: false }
                        : prev,
                    )
                  }}
                  onMapError={msg => notify(msg)}
                />
              </Suspense>
            </section>
          )}

          <section className="games-section" aria-label="Curated preset arenas">
            <div className="games-section-head">
              <h3>Curated Starter Play Areas</h3>
              <span>{summary?.arenas.length ?? 0} presets</span>
            </div>
            <div className="games-arena-list">
              {(summary?.arenas ?? []).map(arena => {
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
                    <small>{arena.locality ? `${arena.locality} · ` : ''}{arena.city}</small>
                    <p>{arena.safetyNotes}</p>
                  </button>
                )
              })}
            </div>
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
              <button type="button" className="secondary-button" onClick={() => void loadLeaderboard(lbScope)}>
                Retry
              </button>
            </div>
          ) : lbRows.length === 0 ? (
            <div className="games-card games-empty-inline-card">
              <Trophy size={24} />
              <b>No ranked players yet in {LEADERBOARD_SCOPES.find(s => s.key === lbScope)?.label}</b>
              <p>Complete your first live Manhunt match once multiplayer launches in Phase 2–4 to claim Rank #1.</p>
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
                  <span className="games-lb-rank">#{row.rankPosition}</span>
                  <div className="games-lb-info">
                    <b>{row.displayName}{row.userId === identity.id ? ' (You)' : ''}</b>
                    <small>
                      LVL {row.level} · {row.gamesWon}W / {row.gamesPlayed}P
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
        /* Player Gaming Profile & Achievements */
        <div className="games-stack">
          <section className="games-card games-xp-card" aria-label="Level and XP">
            <div className="games-xp-top">
              <div>
                <b>{identity.name}</b>
                <span>@{identity.username} · Level {xpProg.level}</span>
              </div>
              <span className="games-xp-total">{stats?.xp ?? 0} Total XP</span>
            </div>
            <div className="games-xp-track" role="progressbar" aria-valuemin={0} aria-valuemax={xpProg.needed} aria-valuenow={xpProg.current}>
              <span style={{ width: `${Math.round(xpProg.ratio * 100)}%` }} />
            </div>
            <small className="games-xp-sub">{xpProg.current} / {xpProg.needed} XP to Level {xpProg.level + 1}</small>
          </section>

          <section className="games-stats-grid" aria-label="Detailed game statistics">
            <div className="games-card games-stat-box"><b>{stats?.gamesPlayed ?? 0}</b><span>Games Played</span></div>
            <div className="games-card games-stat-box"><b>{stats?.gamesWon ?? 0}</b><span>Games Won</span></div>
            <div className="games-card games-stat-box"><b>{stats?.hunterWins ?? 0}</b><span>Hunter Wins</span></div>
            <div className="games-card games-stat-box"><b>{stats?.runnerWins ?? 0}</b><span>Runner Wins</span></div>
            <div className="games-card games-stat-box"><b>{stats?.totalCaptures ?? 0}</b><span>Total Captures</span></div>
            <div className="games-card games-stat-box"><b>{stats?.totalEscapes ?? 0}</b><span>Total Escapes</span></div>
            <div className="games-card games-stat-box"><b>{stats?.objectivesCompleted ?? 0}</b><span>Objectives</span></div>
            <div className="games-card games-stat-box"><b>{formatSurvivalDuration(stats?.totalSurvivalSec ?? 0)}</b><span>Survival Time</span></div>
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
              <b>Recent Match History</b>
              <span className="games-muted-pill">{summary?.recentMatches.length ?? 0}</span>
            </div>
            {summary && summary.recentMatches.length > 0 ? (
              <ul className="games-mini-list">
                {summary.recentMatches.map(m => (
                  <li key={m.matchId} className="games-mini-row">
                    <div className="games-mini-copy">
                      <b>
                        {m.arenaName} ·{' '}
                        <span className={`games-role-tag ${m.role}`}>{m.role}</span>
                      </b>
                      <small>
                        {m.won ? 'Victory' : 'Completed'} · {db.relativeTime(m.endedAt)}
                      </small>
                    </div>
                    <span className="games-lb-xp">+{m.xpEarned} XP</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="games-empty-inline">
                No completed matches yet. Every played Manhunt match and scoreboard breakdown will appear here.
              </p>
            )}
          </section>
        </div>
      )}

      {createOpen && (
        <CreateRoomModal
          arenas={summary?.arenas ?? []}
          defaultArena={selectedArena}
          onClose={() => setCreateOpen(false)}
          onCreated={room => {
            setCreateOpen(false)
            setActiveRoom(room)
            setTab('home')
            notify(`Room "${room.name}" ready — code ${room.code}`)
          }}
          notify={notify}
        />
      )}
    </div>
  )
}
