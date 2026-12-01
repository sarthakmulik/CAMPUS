import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle, Compass, Crosshair, EyeOff, Flag, Footprints, LogOut,
  Navigation, Radio, Shield, ShieldAlert, Skull, Sparkles, Timer, Trophy, Users, XCircle, Zap,
} from 'lucide-react'
import * as db from '../../lib/db'
import { computeTargetVector, formatDistanceMeters } from '../../lib/games/geo'
import { watchGpsPosition, type GpsFix } from '../../lib/games/geolocation'
import {
  cooldownSecondsRemaining,
  formatCountdownClock,
  HUNTER_ABILITIES,
  RUNNER_ABILITIES,
  turnDirectionLabel,
} from '../../lib/games/registry'
import type { GameAbilityKey, GameMatchState } from '../../lib/games/types'
import type { MapClueMarker, MapObjectiveMarker, MapPlayerMarker } from './TacticalMap3D'

const TacticalMap3D = lazy(() => import('./TacticalMap3D'))

type Props = {
  matchId: string
  initialMatch?: GameMatchState | null
  currentUserId: string
  isHost: boolean
  notify: (msg: string) => void
  onFinishedExit: () => void
}

const ABILITY_ICON: Record<GameAbilityKey, typeof Zap> = {
  radar_pulse: Radio,
  footprint_scanner: Footprints,
  area_scan: Compass,
  bounty_target: Crosshair,
  ghost_mode: EyeOff,
  decoy_signal: Sparkles,
  smoke_screen: Shield,
  emergency_escape: Zap,
}

export default function LiveMatchHud({
  matchId,
  initialMatch = null,
  currentUserId,
  isHost,
  notify,
  onFinishedExit,
}: Props) {
  const [match, setMatch] = useState<GameMatchState | null>(initialMatch)
  const [cooldowns, setCooldowns] = useState<Record<string, string>>({})
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(0)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  const [selfFix, setSelfFix] = useState<GpsFix | null>(null)
  const [gpsError, setGpsError] = useState<string | null>(null)
  const [insideZone, setInsideZone] = useState<boolean>(true)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [confirmExitOpen, setConfirmExitOpen] = useState(false)

  const lastGpsPushMsRef = useRef<number>(0)
  const mountedRef = useRef(true)

  const applySnapshot = useCallback((next: GameMatchState, nextCooldowns?: Record<string, string>) => {
    if (!mountedRef.current) return
    setMatch(next)
    if (nextCooldowns) setCooldowns(nextCooldowns)
    const srvMs = Date.parse(next.serverNow)
    if (Number.isFinite(srvMs)) {
      setClockOffsetMs(srvMs - Date.now())
    }
  }, [])

  const pullMatchState = useCallback(async () => {
    try {
      const res = await db.fetchGameMatchState(matchId)
      applySnapshot(res.match, res.cooldowns)
    } catch {
      // Keep UI steady if transient offline
    }
  }, [matchId, applySnapshot])

  useEffect(() => {
    mountedRef.current = true
    void pullMatchState()
    const unsub = db.subscribeGameMatch(matchId, () => {
      void pullMatchState()
    })
    const heartbeat = window.setInterval(() => {
      setNowMs(Date.now())
    }, 1000)
    const serverSync = window.setInterval(() => {
      void pullMatchState()
    }, 6000)
    return () => {
      mountedRef.current = false
      unsub()
      window.clearInterval(heartbeat)
      window.clearInterval(serverSync)
    }
  }, [matchId, pullMatchState])

  // Real-time GPS watch loop during active match
  useEffect(() => {
    if (!match || match.phase === 'ended' || match.phase === 'cancelled' || match.myStatus !== 'active') {
      return
    }
    const stopWatch = watchGpsPosition(
      fix => {
        setSelfFix(fix)
        setGpsError(null)
        const now = Date.now()
        if (now - lastGpsPushMsRef.current < 2400) return
        lastGpsPushMsRef.current = now
        void db.updateMatchGps(matchId, fix)
          .then(res => {
            if (!mountedRef.current) return
            if (typeof res.insideSafeZone === 'boolean') setInsideZone(res.insideSafeZone)
            if (res.warning) notify(res.warning)
            applySnapshot(res.match)
          })
          .catch(() => {
            // Silent retry on next fix cycle
          })
      },
      errMsg => setGpsError(errMsg),
    )
    return () => stopWatch()
  }, [match?.phase, match?.myStatus, matchId, applySnapshot, notify])

  const alignedNowMs = nowMs + clockOffsetMs

  const countdownSec = useMemo(() => {
    if (!match) return 0
    if (match.phase === 'head_start') {
      return Math.max(0, Math.ceil((Date.parse(match.huntStartsAt) - alignedNowMs) / 1000))
    }
    return Math.max(0, Math.ceil((Date.parse(match.endsAt) - alignedNowMs) / 1000))
  }, [match, alignedNowMs])

  // Priority target vector for crisp 3D line + turn-by-turn direction banner
  const targetNav = useMemo(() => {
    if (!match || !selfFix || match.phase === 'ended' || match.phase === 'cancelled') return null
    if (!insideZone) {
      const vec = computeTargetVector(selfFix.lat, selfFix.lng, match.centerLat, match.centerLng)
      return {
        label: 'Safe Zone Center',
        lat: match.centerLat,
        lng: match.centerLng,
        ...vec,
        cue: turnDirectionLabel(vec.bearingDeg, selfFix.headingDeg),
      }
    }
    if (match.myRole === 'hunter') {
      const visibleRunners = match.players.filter(
        p => p.role === 'runner' && p.status === 'active' && p.lat !== null && p.lng !== null,
      )
      if (visibleRunners.length > 0) {
        let best = visibleRunners[0]
        let bestDist = computeTargetVector(selfFix.lat, selfFix.lng, best.lat!, best.lng!).distanceM
        for (const r of visibleRunners.slice(1)) {
          const d = computeTargetVector(selfFix.lat, selfFix.lng, r.lat!, r.lng!).distanceM
          if (d < bestDist) {
            best = r
            bestDist = d
          }
        }
        const vec = computeTargetVector(selfFix.lat, selfFix.lng, best.lat!, best.lng!)
        return {
          label: `Target: ${best.displayName}`,
          lat: best.lat!,
          lng: best.lng!,
          ...vec,
          cue: turnDirectionLabel(vec.bearingDeg, selfFix.headingDeg),
        }
      }
      if (match.clues.length > 0) {
        const clue = match.clues[0]
        const vec = computeTargetVector(selfFix.lat, selfFix.lng, clue.lat, clue.lng)
        return {
          label: clue.label,
          lat: clue.lat,
          lng: clue.lng,
          ...vec,
          cue: turnDirectionLabel(vec.bearingDeg, selfFix.headingDeg),
        }
      }
    } else {
      const nextObj = match.objectives.find(o => o.status === 'active')
      if (nextObj) {
        const vec = computeTargetVector(selfFix.lat, selfFix.lng, nextObj.lat, nextObj.lng)
        return {
          label: `Objective: ${nextObj.title}`,
          lat: nextObj.lat,
          lng: nextObj.lng,
          ...vec,
          cue: turnDirectionLabel(vec.bearingDeg, selfFix.headingDeg),
        }
      }
    }
    return null
  }, [match, selfFix, insideZone])

  const mapMarkers: MapPlayerMarker[] = useMemo(() => {
    if (!match) return []
    return match.players
      .filter(p => p.userId !== currentUserId && p.status === 'active' && p.lat !== null && p.lng !== null)
      .map(p => ({
        id: p.userId,
        label: p.displayName.split(' ')[0] + (p.isBounty ? ' ★' : ''),
        lat: p.lat!,
        lng: p.lng!,
        kind: p.role === match.myRole ? 'teammate' : p.role,
        headingDeg: p.headingDeg,
      }))
  }, [match, currentUserId])

  const mapObjectives: MapObjectiveMarker[] = useMemo(
    () =>
      (match?.objectives ?? []).map(o => ({
        id: o.id,
        label: o.status === 'completed' ? `${o.title} ✓` : o.title,
        lat: o.lat,
        lng: o.lng,
        completed: o.status === 'completed',
      })),
    [match?.objectives],
  )

  const mapClues: MapClueMarker[] = useMemo(
    () =>
      (match?.clues ?? []).map(c => ({
        id: c.id,
        label: c.label,
        lat: c.lat,
        lng: c.lng,
        radiusM: c.radiusM,
      })),
    [match?.clues],
  )

  const triggerAbility = async (key: GameAbilityKey) => {
    if (!match) return
    setBusyKey(key)
    try {
      const res = await db.useMatchAbility(match.id, key)
      applySnapshot(res.match, res.cooldownUntil ? { ...cooldowns, [key]: res.cooldownUntil } : undefined)
      if (res.message) notify(res.message)
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setBusyKey(null)
    }
  }

  const triggerCapture = async (targetUserId: string) => {
    if (!match) return
    setBusyKey(`cap:${targetUserId}`)
    try {
      const next = await db.attemptMatchCapture(match.id, targetUserId)
      applySnapshot(next)
      notify('Runner captured!')
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setBusyKey(null)
    }
  }

  const triggerObjective = async (objectiveId: string) => {
    if (!match) return
    setBusyKey(`obj:${objectiveId}`)
    try {
      const res = await db.completeMatchObjective(match.id, objectiveId)
      applySnapshot(res.match)
      if (res.message) notify(res.message)
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleEmergencyExit = async () => {
    if (!match) return
    setBusyKey('exit')
    try {
      await db.emergencyExitMatch(match.id)
      notify('Exited match safely — GPS sharing stopped.')
      onFinishedExit()
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleHostCancel = async () => {
    if (!match) return
    setBusyKey('cancel')
    try {
      const next = await db.cancelMatchAsHost(match.id)
      applySnapshot(next)
      notify('Match cancelled for all players.')
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setBusyKey(null)
    }
  }

  if (!match) {
    return (
      <div className="games-stack" aria-busy="true">
        <div className="games-skel games-skel-map" />
        <div className="games-skel games-skel-row" />
      </div>
    )
  }

  // Phase 6: Dedicated Post-Match Results & Rewards View
  if (match.phase === 'ended' || match.phase === 'cancelled') {
    const me = match.players.find(p => p.userId === currentUserId)
    const didWin =
      match.winnerSide !== 'cancelled' &&
      ((me?.role === 'hunter' && match.winnerSide === 'hunters') ||
        (me?.role === 'runner' && match.winnerSide === 'runners' && me?.status === 'active'))
    const survivedRunners = match.players.filter(p => p.role === 'runner' && p.status === 'active').length
    const capturedRunners = match.players.filter(p => p.role === 'runner' && p.status !== 'active').length
    const totalMatchSec = Math.max(
      0,
      Math.round((Date.parse(match.endedAt ?? match.serverNow) - Date.parse(match.startedAt)) / 1000),
    )

    return (
      <div className="games-stack">
        <section className={`games-card games-results-hero ${didWin ? 'win' : match.winnerSide === 'cancelled' ? 'neutral' : 'loss'}`}>
          <span className="games-trophy-crest" aria-hidden="true">
            <Trophy size={26} />
          </span>
          <span className="games-results-badge">
            {match.winnerSide === 'cancelled'
              ? 'MATCH CANCELLED'
              : didWin
                ? 'VICTORY'
                : 'MATCH RESULTS'}
          </span>
          <h2>
            {match.winnerSide === 'hunters'
              ? 'Hunters Swept the Field!'
              : match.winnerSide === 'runners'
                ? 'Runners Survived!'
                : 'Match Ended Safely'}
          </h2>
          <p>{match.endReason}</p>

          {match.winnerSide !== 'cancelled' && (
            <div className="games-vs-board">
              <div className="games-vs-side runners">
                <small>Runners</small>
                <b>{survivedRunners} Survived</b>
              </div>
              <span className="games-vs-badge">VS</span>
              <div className="games-vs-side hunters">
                <small>Hunters</small>
                <b>{capturedRunners} Captured</b>
              </div>
            </div>
          )}

          {me && match.winnerSide !== 'cancelled' && (
            <div className="games-results-kpis">
              <div>
                <small>Duration</small>
                <b>{formatCountdownClock(totalMatchSec)}</b>
              </div>
              <div>
                <small>XP Earned</small>
                <b className="xp">+{me.xpEarned} XP</b>
              </div>
              <div>
                <small>Captures / Obj</small>
                <b>{me.capturesCount} / {me.objectivesCount}</b>
              </div>
            </div>
          )}
        </section>

        <section className="games-card" aria-label="Match scoreboard">
          <div className="games-card-head">
            <b><Users size={14} /> Final Scoreboard</b>
            <span className="games-muted-pill">{match.arenaName}</span>
          </div>
          <ul className="games-roster-list">
            {match.players.map(p => (
              <li key={p.userId} className="games-roster-row">
                <div className="games-roster-profile">
                  {p.avatarUrl ? (
                    <img src={p.avatarUrl} alt={p.displayName} className="games-avatar-img" />
                  ) : (
                    <span className="games-avatar-fallback">{db.initialsFor(p.displayName)}</span>
                  )}
                  <div className="games-roster-copy">
                    <b>
                      {p.displayName}{p.userId === currentUserId ? ' (You)' : ''}
                      <span className={`games-role-tag ${p.role}`}>{p.role}</span>
                    </b>
                    <small>
                      {p.status} · {p.capturesCount} cap · {p.objectivesCount} obj
                    </small>
                  </div>
                </div>
                <span className="games-lb-xp">+{p.xpEarned} XP</span>
              </li>
            ))}
          </ul>
        </section>

        <button type="button" className="primary-button" onClick={onFinishedExit}>
          Return to CAMPUS Games
        </button>
      </div>
    )
  }

  const abilities = match.myRole === 'hunter' ? HUNTER_ABILITIES : RUNNER_ABILITIES
  const activeRunners = match.players.filter(p => p.role === 'runner' && p.status === 'active')
  const ghostRemSec = cooldownSecondsRemaining(match.myGhostUntil, alignedNowMs)

  return (
    <div className="games-stack">
      {/* Live Role & Clock Header */}
      <section className={`games-match-banner ${match.myRole}`}>
        <div className="games-match-banner-left">
          <span className="games-match-role-pill">
            {match.myRole === 'hunter' ? <Crosshair size={13} /> : <Shield size={13} />}
            {match.myRole.toUpperCase()} · {match.myStatus.toUpperCase()}
          </span>
          <small>
            {match.phase === 'head_start'
              ? match.myRole === 'hunter'
                ? 'Hold position — Runners escaping!'
                : 'Head start! Sprint into cover!'
              : match.phase === 'final_hunt'
                ? 'FINAL HUNT — All runner signals pulsing!'
                : `${activeRunners.length} runner${activeRunners.length === 1 ? '' : 's'} remaining`}
          </small>
        </div>
        <div className="games-match-clock">
          <small>{match.phase === 'head_start' ? 'HUNT IN' : 'TIME LEFT'}</small>
          <strong><Timer size={14} /> {formatCountdownClock(countdownSec)}</strong>
        </div>
      </section>

      {/* Alerts: Out of Safe Zone / GPS Error / Smoke / Ghost */}
      {!insideZone && match.myStatus === 'active' && (
        <div className="games-zone-alert" role="alert">
          <AlertTriangle size={16} />
          <span>Outside shrinking safe zone ({match.currentSafeRadiusM}m)! Move inward immediately!</span>
        </div>
      )}

      {gpsError && (
        <div className="games-zone-alert warn" role="status">
          <AlertTriangle size={16} />
          <span>{gpsError}</span>
        </div>
      )}

      {ghostRemSec > 0 && (
        <div className="games-stealth-pill">
          <EyeOff size={14} /> Ghost Stealth Active ({ghostRemSec}s remaining)
        </div>
      )}

      {/* Turn-by-Turn Vector Guidance Strip */}
      {targetNav && (
        <section className="games-turn-card" aria-label="Turn guidance">
          <div className="games-turn-icon">
            <Navigation
              size={18}
              style={{
                transform: `rotate(${Math.round(targetNav.bearingDeg - (selfFix?.headingDeg ?? 0))}deg)`,
              }}
            />
          </div>
          <div className="games-turn-copy">
            <b>{targetNav.cue} · {formatDistanceMeters(targetNav.distanceM)}</b>
            <small>{targetNav.label}</small>
          </div>
          <span className="games-muted-pill">
            {selfFix ? `±${Math.round(selfFix.accuracyM)}m GPS` : 'Acquiring GPS'}
          </span>
        </section>
      )}

      {/* Full Tactical 3D Map Stage with Floating HUD Overlays */}
      <div className="games-map-stage">
        <Suspense fallback={<div className="games-skel games-skel-map" />}>
          <TacticalMap3D
            centerLat={match.centerLat}
            centerLng={match.centerLng}
            boundaryRadiusM={match.initialRadiusM}
            safeRadiusM={match.currentSafeRadiusM}
            height={350}
            followSelf
            selfFix={selfFix}
            markers={mapMarkers}
            objectives={mapObjectives}
            clues={mapClues}
            targetCoord={targetNav ? { lat: targetNav.lat, lng: targetNav.lng } : null}
            onMapError={msg => notify(msg)}
          />
        </Suspense>

        <div className="games-stage-top-left">
          <span className={`games-hud-pill ${!insideZone ? 'danger' : ''}`}>
            <Timer size={12} /> {match.phase === 'head_start' ? 'Head Start' : 'Safe Zone'} · {formatCountdownClock(countdownSec)}
          </span>
        </div>

        <div className="games-stage-top-right">
          <span className="games-hud-pill dark">
            <Users size={12} /> {activeRunners.length}/{match.players.length}
          </span>
        </div>

        <div className="games-stage-legend" aria-hidden="true">
          <span><i style={{ background: '#38bdf8' }} /> You</span>
          <span><i style={{ background: '#3b82f6' }} /> Ally</span>
          <span><i style={{ background: '#f43f5e' }} /> Hunter</span>
          <span><i style={{ background: '#facc15' }} /> Obj</span>
          <span><i style={{ background: '#10b981' }} /> Safe</span>
        </div>
      </div>

      {/* Hunter Capture Panel */}
      {match.myRole === 'hunter' && match.myStatus === 'active' && (
        <section className="games-card" aria-label="Capture runners">
          <div className="games-card-head">
            <b><Crosshair size={14} /> Capture Targets ({match.captureRadiusM}m range)</b>
            <span className="games-muted-pill">
              {match.phase === 'head_start' ? 'Locked during head start' : `${activeRunners.length} active`}
            </span>
          </div>
          {match.phase === 'head_start' ? (
            <p className="games-empty-inline">
              Capture unlocks in {countdownSec}s once the runner head start ends.
            </p>
          ) : activeRunners.length === 0 ? (
            <p className="games-empty-inline">All runners have been captured!</p>
          ) : (
            <ul className="games-mini-list">
              {activeRunners.map(r => {
                const distM =
                  selfFix && r.lat !== null && r.lng !== null
                    ? computeTargetVector(selfFix.lat, selfFix.lng, r.lat, r.lng).distanceM
                    : null
                const inRange = distM !== null && distM <= match.captureRadiusM + 8
                return (
                  <li key={r.userId} className="games-mini-row">
                    <div className="games-mini-copy">
                      <b>{r.displayName}{r.isBounty ? ' (BOUNTY)' : ''}</b>
                      <small>
                        {distM !== null
                          ? `${formatDistanceMeters(distM)} away`
                          : 'Signal hidden — use Radar/Footprints'}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="primary-button games-xs-btn"
                      disabled={busyKey === `cap:${r.userId}` || (!inRange && r.lat !== null)}
                      onClick={() => void triggerCapture(r.userId)}
                    >
                      {busyKey === `cap:${r.userId}` ? 'Verifying…' : 'Tag / Capture'}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      )}

      {/* Special Abilities Bar */}
      {match.abilitiesEnabled && match.myStatus === 'active' && (
        <section className="games-card" aria-label="Special abilities">
          <div className="games-card-head">
            <b><Zap size={14} /> {match.myRole === 'hunter' ? 'Hunter Abilities' : 'Runner Abilities'}</b>
            <span className="games-muted-pill">Server Cooldown</span>
          </div>
          <div className="games-ability-grid">
            {abilities.map(ab => {
              const Icon = ABILITY_ICON[ab.key] ?? Zap
              const cdSec = cooldownSecondsRemaining(cooldowns[ab.key], alignedNowMs)
              const lockedByHeadStart = match.phase === 'head_start' && match.myRole === 'hunter'
              return (
                <button
                  key={ab.key}
                  type="button"
                  className={`games-ability-btn ${cdSec > 0 ? 'cooling' : ''}`}
                  disabled={cdSec > 0 || lockedByHeadStart || busyKey === ab.key}
                  onClick={() => void triggerAbility(ab.key)}
                >
                  <Icon size={15} />
                  <b>{ab.label}</b>
                  <small>{cdSec > 0 ? `${cdSec}s` : ab.shortHint}</small>
                </button>
              )
            })}
          </div>
        </section>
      )}

      {/* Live Map Field Objectives */}
      <section className="games-card" aria-label="Field objectives">
        <div className="games-card-head">
          <b><Flag size={14} /> Field Checkpoints</b>
          <span className="games-muted-pill">
            {match.objectives.filter(o => o.status === 'completed').length}/{match.objectives.length} claimed
          </span>
        </div>
        <ul className="games-mini-list">
          {match.objectives.map(obj => {
            const distM = selfFix ? computeTargetVector(selfFix.lat, selfFix.lng, obj.lat, obj.lng).distanceM : null
            return (
              <li key={obj.id} className="games-mini-row">
                <div className="games-mini-copy">
                  <b>{obj.title}</b>
                  <small>
                    {obj.status === 'completed'
                      ? 'Completed'
                      : distM !== null
                        ? `${formatDistanceMeters(distM)} away (within ${obj.radiusM}m)`
                        : 'Acquiring distance…'}
                  </small>
                </div>
                {obj.status === 'active' && match.myStatus === 'active' && (
                  <button
                    type="button"
                    className="secondary-button games-xs-btn"
                    disabled={busyKey === `obj:${obj.id}`}
                    onClick={() => void triggerObjective(obj.id)}
                  >
                    Claim
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      </section>

      {/* Live Match Feed & Emergency Controls */}
      <section className="games-card" aria-label="Match activity and safety controls">
        <div className="games-card-head">
          <b><Skull size={14} /> Match Log</b>
          <span className="games-muted-pill">{match.currentSafeRadiusM}m safe ring</span>
        </div>
        <ul className="games-event-feed">
          {match.events.slice(0, 6).map(ev => (
            <li key={ev.id}>
              <span>{String(ev.payload.message ?? ev.eventType.replace(/_/g, ' '))}</span>
            </li>
          ))}
        </ul>

        <div className="games-emergency-bar">
          {!confirmExitOpen ? (
            <button
              type="button"
              className="secondary-button games-small-btn"
              onClick={() => setConfirmExitOpen(true)}
            >
              <ShieldAlert size={14} /> Safety / Exit Match
            </button>
          ) : (
            <div className="games-confirm-strip">
              <button
                type="button"
                className="secondary-button games-small-btn"
                disabled={busyKey === 'exit'}
                onClick={() => void handleEmergencyExit()}
              >
                <LogOut size={14} /> Leave Match Safely
              </button>
              {isHost && (
                <button
                  type="button"
                  className="secondary-button games-small-btn games-danger-btn"
                  disabled={busyKey === 'cancel'}
                  onClick={() => void handleHostCancel()}
                >
                  <XCircle size={14} /> Cancel Match for All
                </button>
              )}
              <button
                type="button"
                className="games-inline-link"
                onClick={() => setConfirmExitOpen(false)}
              >
                Keep Playing
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
