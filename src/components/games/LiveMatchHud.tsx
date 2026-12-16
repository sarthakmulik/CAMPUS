import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { lazyWithRetry } from '../../lib/lazyWithRetry'
import {
  AlertTriangle, Compass, Crosshair, EyeOff, Flag, Footprints, LogOut,
  Minimize2, Navigation, Radio, Shield, ShieldAlert, Skull, Sparkles, Timer, Trophy, Users, Volume2, VolumeX, WifiOff, X, XCircle, Zap,
} from 'lucide-react'
import * as db from '../../lib/db'
import AvatarImage from '../AvatarImage'
import { computeTargetVector, formatDistanceMeters } from '../../lib/games/geo'
import {
  checkGpsPermission,
  startMatchLocationForegroundService,
  stopMatchLocationForegroundService,
  verifyCompulsoryGps,
  watchGpsPosition,
  type GpsFix,
  type GpsPermissionState,
} from '../../lib/games/geolocation'
import {
  applyGpsAnchorToCursor,
  classifyPlayerEnvironment,
  stepInertialCursor,
  toPdrEstimatedFix,
  watchInertialSensors,
  type ImuReading,
  type InertialCursorState,
} from '../../lib/games/inertialPdr'
import {
  cooldownSecondsRemaining,
  formatCountdownClock,
  HUNTER_ABILITIES,
  RUNNER_ABILITIES,
  turnDirectionLabel,
} from '../../lib/games/registry'
import { clearActiveGameSession, saveActiveGameSession } from '../../lib/games/sessionStore'
import {
  isGameSfxMuted,
  playAbilitySfx,
  playCaptureSfx,
  playCountdownTick,
  playObjectiveSfx,
  playZoneWarningSfx,
  setGameSfxMuted,
} from '../../lib/games/soundEngine'
import { predictPlayerPosition, shouldPublishGpsFix } from '../../lib/games/telemetryEngine'
import type { SourceDivergenceReport } from '../../lib/games/qualityEngine'
import type { GameAbilityKey, GameMatchState } from '../../lib/games/types'
import { gameHaptic } from '../../platform/haptics'
import { onAppPause, onAppResume } from '../../platform/lifecycle'
import { setGameBackGuard } from '../../platform/nativeNavigation'
import GpsRequiredGate from './GpsRequiredGate'
import LocationDiagnosticsDrawer from './LocationDiagnosticsDrawer'
import type { MapClueMarker, MapDiagnosticPin, MapObjectiveMarker, MapPlayerMarker } from './TacticalMap3D'

const TacticalMap3D = lazyWithRetry(() => import('./TacticalMap3D'))

type Props = {
  matchId: string
  initialMatch?: GameMatchState | null
  currentUserId: string
  isHost: boolean
  notify: (msg: string) => void
  onMinimizeMatch?: () => void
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

function MatchCountdownClock({
  phase,
  huntStartsAt,
  endsAt,
  clockOffsetMs,
}: {
  phase: GameMatchState['phase']
  huntStartsAt: string
  endsAt: string
  clockOffsetMs: number
}) {
  const [tickMs, setTickMs] = useState(() => Date.now())
  useEffect(() => {
    let id: number | null = window.setInterval(() => setTickMs(Date.now()), 1000)
    const unsubPause = onAppPause(() => {
      if (id !== null) {
        window.clearInterval(id)
        id = null
      }
    })
    const unsubResume = onAppResume(() => {
      setTickMs(Date.now())
      if (id === null) {
        id = window.setInterval(() => setTickMs(Date.now()), 1000)
      }
    })
    return () => {
      unsubPause()
      unsubResume()
      if (id !== null) window.clearInterval(id)
    }
  }, [])
  const aligned = tickMs + clockOffsetMs
  const target = phase === 'head_start' ? Date.parse(huntStartsAt) : Date.parse(endsAt)
  const sec = Math.max(0, Math.ceil((target - aligned) / 1000))
  return (
    <div className={`games-fs-clock ${sec <= 60 ? 'urgent' : ''}`}>
      <Timer size={13} />
      <strong>{formatCountdownClock(sec)}</strong>
    </div>
  )
}

export default function LiveMatchHud({
  matchId,
  initialMatch = null,
  currentUserId,
  isHost,
  notify,
  onMinimizeMatch,
  onFinishedExit,
}: Props) {
  const [match, setMatch] = useState<GameMatchState | null>(initialMatch)
  const [cooldowns, setCooldowns] = useState<Record<string, string>>({})
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(0)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  const [selfFix, setSelfFix] = useState<GpsFix | null>(null)
  const [rawLatestFix, setRawLatestFix] = useState<GpsFix | null>(null)
  const [rawSourcesMap, setRawSourcesMap] = useState<Partial<Record<string, GpsFix>>>({})
  const [sourceDivergence, setSourceDivergence] = useState<SourceDivergenceReport | null>(null)
  const [gpsError, setGpsError] = useState<string | null>(null)
  const [gpsGateState, setGpsGateState] = useState<GpsPermissionState>('granted')
  const [gpsLockedOut, setGpsLockedOut] = useState<boolean>(false)
  const [insideZone, setInsideZone] = useState<boolean>(true)

  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator === 'undefined' ? true : navigator.onLine,
  )
  const [realtimeStatus, setRealtimeStatus] = useState<string>('CONNECTING')
  const [queuedFixesCount, setQueuedFixesCount] = useState<number>(0)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [confirmExitOpen, setConfirmExitOpen] = useState(false)
  const [backGuardSheetOpen, setBackGuardSheetOpen] = useState(false)
  const [drawerTab, setDrawerTab] = useState<'targets' | 'objectives' | 'log' | null>(null)
  const [showLegend, setShowLegend] = useState(false)
  const [diagOpen, setDiagOpen] = useState(false)
  const [showDiagOverlay, setShowDiagOverlay] = useState(false)
  const [sfxMuted, setSfxMuted] = useState<boolean>(() => isGameSfxMuted())
  const [sonarSeq, setSonarSeq] = useState<number>(0)
  const [livePdrFix, setLivePdrFix] = useState<GpsFix | null>(null)
  const [imuMeta, setImuMeta] = useState<Pick<ImuReading, 'elevationDeltaM' | 'lightLux' | 'inPocket'>>({})

  // Concurrency / Race Condition Guards (single-flight & monotonic sequence stamps)
  const mountedRef = useRef(true)
  const pullSeqRef = useRef(0)
  const appliedPullSeqRef = useRef(0)
  const gpsUploadSeqRef = useRef(0)
  const realtimeStatusRef = useRef<string>('CONNECTING')
  const pullDebounceRef = useRef<number | null>(null)
  const gpsInFlightRef = useRef(false)
  const pendingQueuedFixRef = useRef<GpsFix | null>(null)
  const lastUploadedFixRef = useRef<GpsFix | null>(null)
  const actionMutexRef = useRef<boolean>(false)
  const inertialCursorRef = useRef<InertialCursorState | null>(null)
  const headingDispatchMsRef = useRef<number>(0)
  const lastDispatchedHeadingRef = useRef<number | null>(null)
  const pdrDispatchMsRef = useRef<number>(0)
  const lastPdrStepsRef = useRef<number>(0)
  const lastPdrHeadingRef = useRef<number | null>(null)
  const prevInsideZoneRef = useRef<boolean>(true)
  const lastTickSecRef = useRef<number>(-1)
  const [syncTelemetry, setSyncTelemetry] = useState<{
    lastSeq: number
    lastSentAt: number | null
    lastAckAt: number | null
    lastLatencyMs: number | null
    lastWarning: string | null
    lastError: string | null
    uploadedCount: number
  }>({
    lastSeq: 0,
    lastSentAt: null,
    lastAckAt: null,
    lastLatencyMs: null,
    lastWarning: null,
    lastError: null,
    uploadedCount: 0,
  })

  const applySnapshot = useCallback(
    (next: GameMatchState, nextCooldowns?: Record<string, string>, seq = 0) => {
      if (!mountedRef.current) return
      if (seq > 0 && seq < appliedPullSeqRef.current) return
      if (seq > 0) appliedPullSeqRef.current = seq

      setMatch(next)
      if (nextCooldowns) setCooldowns(nextCooldowns)
      const srvMs = Date.parse(next.serverNow)
      if (Number.isFinite(srvMs)) {
        setClockOffsetMs(srvMs - Date.now())
      }
    },
    [],
  )

  const pullMatchState = useCallback(async () => {
    const seq = ++pullSeqRef.current
    try {
      const res = await db.fetchGameMatchState(matchId)
      applySnapshot(res.match, res.cooldowns, seq)
    } catch {
      // Offline / transient network blip — keep cached match HUD running smoothly
    }
  }, [matchId, applySnapshot])

  const scheduleDebouncedPull = useCallback(() => {
    if (pullDebounceRef.current !== null) {
      window.clearTimeout(pullDebounceRef.current)
    }
    pullDebounceRef.current = window.setTimeout(() => {
      pullDebounceRef.current = null
      void pullMatchState()
    }, 450)
  }, [pullMatchState])

  // Single-flight GPS transmitter with offline coalescing queue (Uber driver telemetry rule)
  const dispatchGpsFix = useCallback(
    async (fix: GpsFix) => {
      if (!mountedRef.current) return
      if (gpsInFlightRef.current) {
        pendingQueuedFixRef.current = fix
        setQueuedFixesCount(1)
        return
      }
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        pendingQueuedFixRef.current = fix
        setQueuedFixesCount(1)
        return
      }

      gpsInFlightRef.current = true
      const seq = ++gpsUploadSeqRef.current
      const sentAt = Date.now()
      try {
        const res = await db.updateMatchGps(matchId, {
          lat: fix.lat,
          lng: fix.lng,
          accuracyM: fix.accuracyM,
          headingDeg: fix.headingDeg,
          speedMps: fix.speedMps,
          timestamp: fix.timestamp,
          source: fix.source ?? 'FUSED',
          provider: fix.provider,
          quality: fix.quality ?? 'FAIR',
          altitudeM: fix.altitudeM ?? null,
          usedSatellites: fix.usedSatellites ?? null,
          avgCn0DbHz: fix.avgCn0DbHz ?? null,
          isMock: Boolean(fix.isMock),
          isEstimated: Boolean(fix.isEstimated),
          seq,
        })
        if (!mountedRef.current) return
        const ackAt = Date.now()
        lastUploadedFixRef.current = fix
        setSyncTelemetry(prev => ({
          lastSeq: seq,
          lastSentAt: sentAt,
          lastAckAt: ackAt,
          lastLatencyMs: ackAt - sentAt,
          lastWarning: res.warning ?? null,
          lastError: null,
          uploadedCount: prev.uploadedCount + 1,
        }))
        if (typeof res.insideSafeZone === 'boolean') setInsideZone(res.insideSafeZone)
        if (res.warning) notify(res.warning)
        applySnapshot(res.match, undefined, ++pullSeqRef.current)
      } catch (err) {
        if (mountedRef.current) {
          setSyncTelemetry(prev => ({
            ...prev,
            lastSeq: seq,
            lastSentAt: sentAt,
            lastError: err instanceof Error ? err.message : 'GPS sync failed',
          }))
        }
        // Unstable network: keep latest position armed to flush immediately on reconnect
        pendingQueuedFixRef.current = fix
        setQueuedFixesCount(1)
      } finally {
        gpsInFlightRef.current = false
        const queued = pendingQueuedFixRef.current
        if (queued && mountedRef.current && (typeof navigator === 'undefined' || navigator.onLine)) {
          pendingQueuedFixRef.current = null
          setQueuedFixesCount(0)
          void dispatchGpsFix(queued)
        }
      }
    },
    [matchId, applySnapshot, notify],
  )

  // Verify compulsory GPS on mount & whenever Android app returns to foreground
  const runCompulsoryGpsAudit = useCallback(async () => {
    const check = await verifyCompulsoryGps()
    if (!mountedRef.current) return
    setGpsGateState(check.state)
    if (check.ok && check.fix) {
      setGpsLockedOut(false)
      setGpsError(null)
      setSelfFix(check.fix)
      void dispatchGpsFix(check.fix)
    } else {
      setGpsLockedOut(true)
      setGpsError(check.reason ?? 'Precise GPS must stay enabled during Manhunt.')
    }
  }, [dispatchGpsFix])

  useEffect(() => {
    mountedRef.current = true
    void pullMatchState()
    void checkGpsPermission().then(st => {
      if (!mountedRef.current) return
      setGpsGateState(st)
      if (st !== 'granted') {
        void runCompulsoryGpsAudit()
      }
    })

    const unsub = db.subscribeGameMatch(
      matchId,
      () => scheduleDebouncedPull(),
      status => {
        realtimeStatusRef.current = status
        setRealtimeStatus(prev => (prev === status ? prev : status))
      },
    )

    const heartbeat = window.setInterval(() => {
      setNowMs(Date.now())
    }, 3000)

    // Safety fallback sync: 7s heartbeat when SUBSCRIBED, 4s fast recovery if disconnected
    let tickCounter = 0
    const fallbackSync = window.setInterval(() => {
      tickCounter += 1
      if (realtimeStatusRef.current !== 'SUBSCRIBED' || tickCounter % 2 === 0) {
        void pullMatchState()
      }
    }, 3500)

    const handleOnline = () => {
      setIsOnline(true)
      void pullMatchState()
      const queued = pendingQueuedFixRef.current
      if (queued) {
        pendingQueuedFixRef.current = null
        setQueuedFixesCount(0)
        void dispatchGpsFix(queued)
      }
    }
    const handleOffline = () => setIsOnline(false)

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    const unsubResume = onAppResume(() => {
      if (!mountedRef.current) return
      void runCompulsoryGpsAudit()
      void pullMatchState()
    })

    return () => {
      mountedRef.current = false
      unsub()
      if (pullDebounceRef.current !== null) window.clearTimeout(pullDebounceRef.current)
      window.clearInterval(heartbeat)
      window.clearInterval(fallbackSync)
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      unsubResume()
    }
  }, [matchId, pullMatchState, scheduleDebouncedPull, dispatchGpsFix, runCompulsoryGpsAudit])

  // Persist active match for 1-tap instant rejoin anywhere in CAMPUS + shield Android hardware Back
  const isMatchLive = !match || (match.phase !== 'ended' && match.phase !== 'cancelled')
  useEffect(() => {
    if (!match) return
    if (match.phase === 'ended' || match.phase === 'cancelled') {
      clearActiveGameSession()
      return
    }
    saveActiveGameSession({
      userId: currentUserId,
      roomId: match.roomId,
      roomCode: 'LIVE',
      roomName: match.arenaName || 'Real-World Manhunt',
      matchId: match.id,
    })
  }, [match?.id, match?.roomId, match?.arenaName, match?.phase, currentUserId])

  useEffect(() => {
    if (!isMatchLive) {
      setGameBackGuard(null)
      return
    }
    setGameBackGuard(() => {
      setBackGuardSheetOpen(true)
      return true
    })
    return () => setGameBackGuard(null)
  }, [isMatchLive])

  // Keep screen awake during active match so Android/mobile pocket & idle screen-off doesn't pause GPS
  useEffect(() => {
    if (!isMatchLive || typeof navigator === 'undefined') return
    type WakeSentinelLike = { release: () => Promise<void> }
    const navWithWakeLock = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeSentinelLike> }
    }
    if (!navWithWakeLock.wakeLock) return
    let active = true
    let sentinel: WakeSentinelLike | null = null
    const acquire = async () => {
      try {
        const next = await navWithWakeLock.wakeLock?.request('screen')
        if (!active) {
          void next?.release().catch(() => undefined)
          return
        }
        sentinel = next ?? null
      } catch {
        // Wake lock unsupported or battery saver declined — GPS watch still works normally
      }
    }
    void acquire()
    const onVis = () => {
      if (document.visibilityState === 'visible') void acquire()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      active = false
      document.removeEventListener('visibilitychange', onVis)
      void sentinel?.release().catch(() => undefined)
    }
  }, [isMatchLive])

  // Foreground location service lifecycle for live Android matches so screen lock does not drop GNSS
  useEffect(() => {
    if (!isMatchLive) {
      stopMatchLocationForegroundService()
      return
    }
    startMatchLocationForegroundService(match?.arenaName ? `${match.arenaName} · Live Manhunt` : 'Live GPS match active')
    return () => {
      stopMatchLocationForegroundService()
    }
  }, [isMatchLive, match?.arenaName])

  // Real-time GPS watch stream gated through adaptive delta uploader (uploads ONLY real GNSS/Fused/Web fixes, NEVER PDR)
  useEffect(() => {
    if (!match || match.phase === 'ended' || match.phase === 'cancelled' || match.myStatus !== 'active') {
      return
    }
    const stopWatch = watchGpsPosition(
      fix => {
        const nextCursor = applyGpsAnchorToCursor(inertialCursorRef.current, fix)
        inertialCursorRef.current = nextCursor
        const anchoredFix: GpsFix = {
          ...fix,
          headingDeg: nextCursor.headingDeg,
          isEstimated: false,
        }
        setSelfFix(anchoredFix)
        lastPdrStepsRef.current = 0
        lastPdrHeadingRef.current = anchoredFix.headingDeg
        setLivePdrFix(null)
        setGpsError(null)
        setGpsLockedOut(false)

        const distCenter = computeTargetVector(
          anchoredFix.lat,
          anchoredFix.lng,
          match.centerLat,
          match.centerLng,
        ).distanceM
        const nearZoneBoundary = Math.abs(match.currentSafeRadiusM - distCenter) <= 18
        if (match.myRole === 'runner') {
          const nextInside = distCenter <= Math.max(match.currentSafeRadiusM, 40)
          if (prevInsideZoneRef.current && !nextInside) {
            playZoneWarningSfx()
            gameHaptic('alert')
          }
          prevInsideZoneRef.current = nextInside
          setInsideZone(nextInside)
        }

        const gate = shouldPublishGpsFix(lastUploadedFixRef.current, anchoredFix, {
          nearZoneBoundary,
          nowMs: Date.now(),
        })
        if (gate.shouldSend) {
          void dispatchGpsFix(anchoredFix)
        }
      },
      errMsg => {
        setGpsError(errMsg)
        void checkGpsPermission().then(st => {
          if (!mountedRef.current) return
          setGpsGateState(st)
          if (st !== 'granted') setGpsLockedOut(true)
        })
      },
      rawFix => {
        if (!mountedRef.current) return
        setRawLatestFix(rawFix)
        const srcKey = rawFix.source ?? rawFix.provider ?? 'unknown'
        setRawSourcesMap(prev => ({ ...prev, [srcKey]: rawFix }))
      },
      pipelineState => {
        if (!mountedRef.current) return
        setSourceDivergence(prev => {
          const next = pipelineState.divergence
          if (
            prev &&
            prev.hasConflict === next.hasConflict &&
            prev.maxDistanceMeters === next.maxDistanceMeters &&
            prev.resolvedBy === next.resolvedBy
          ) {
            return prev
          }
          return next
        })
      },
    )
    const stopInertial = watchInertialSensors(reading => {
      if (reading.elevationDeltaM != null || reading.lightLux != null) {
        setImuMeta(prev => {
          const elevChanged =
            (prev.elevationDeltaM == null) !== (reading.elevationDeltaM == null) ||
            (prev.elevationDeltaM != null &&
              reading.elevationDeltaM != null &&
              Math.abs(prev.elevationDeltaM - reading.elevationDeltaM) >= 0.4)
          const luxChanged =
            (prev.lightLux == null) !== (reading.lightLux == null) ||
            (prev.lightLux != null &&
              reading.lightLux != null &&
              Math.abs(prev.lightLux - reading.lightLux) >= 10)
          const pocketChanged = prev.inPocket !== reading.inPocket
          if (!elevChanged && !luxChanged && !pocketChanged) {
            return prev
          }
          return {
            elevationDeltaM: reading.elevationDeltaM,
            lightLux: reading.lightLux,
            inPocket: reading.inPocket,
          }
        })
      }
      const nextCursor = stepInertialCursor(inertialCursorRef.current, reading)
      if (!nextCursor) return
      inertialCursorRef.current = nextCursor

      // Keep real GPS anchor immutable and coalesce PDR / compass updates so
      // ~15Hz Android IMU packets never force 15Hz React re-renders over MapLibre.
      const now = reading.ts || Date.now()
      if (nextCursor.stepsSinceGps > 0 && nextCursor.baseGps.accuracyM <= 45 && !nextCursor.baseGps.coarseOnly) {
        const stepChanged = nextCursor.stepsSinceGps !== lastPdrStepsRef.current
        const prevPdrH = lastPdrHeadingRef.current
        const curH = nextCursor.headingDeg
        const deltaH =
          curH === null
            ? 0
            : prevPdrH === null
              ? 180
              : Math.abs((((curH - prevPdrH) % 360) + 540) % 360 - 180)
        const elapsed = now - pdrDispatchMsRef.current
        if ((stepChanged && elapsed >= 180) || (deltaH >= 6 && elapsed >= 280)) {
          pdrDispatchMsRef.current = now
          lastPdrStepsRef.current = nextCursor.stepsSinceGps
          if (curH !== null) lastPdrHeadingRef.current = curH
          setLivePdrFix(toPdrEstimatedFix(nextCursor, now))
        }
      } else if (nextCursor.headingDeg !== null) {
        const prevH = lastDispatchedHeadingRef.current
        const deltaH = prevH === null ? 180 : Math.abs((((nextCursor.headingDeg - prevH) % 360) + 540) % 360 - 180)
        if (deltaH >= 6 && now - headingDispatchMsRef.current >= 280) {
          headingDispatchMsRef.current = now
          lastDispatchedHeadingRef.current = nextCursor.headingDeg
          setSelfFix(prev => (prev && prev.headingDeg !== nextCursor.headingDeg ? { ...prev, headingDeg: nextCursor.headingDeg } : prev))
        }
      }
    })
    return () => {
      stopWatch()
      stopInertial()
    }
  }, [
    match?.phase,
    match?.myStatus,
    match?.myRole,
    match?.centerLat,
    match?.centerLng,
    match?.currentSafeRadiusM,
    dispatchGpsFix,
  ])

  const alignedNowMs = nowMs + clockOffsetMs

  const countdownSec = useMemo(() => {
    if (!match) return 0
    if (match.phase === 'head_start') {
      return Math.max(0, Math.ceil((Date.parse(match.huntStartsAt) - alignedNowMs) / 1000))
    }
    return Math.max(0, Math.ceil((Date.parse(match.endsAt) - alignedNowMs) / 1000))
  }, [match, alignedNowMs])

  useEffect(() => {
    if (!match || match.phase === 'ended' || match.phase === 'cancelled') return
    if (countdownSec > 0 && countdownSec <= 5 && countdownSec !== lastTickSecRef.current) {
      lastTickSecRef.current = countdownSec
      playCountdownTick(false)
      gameHaptic('tick')
    } else if (countdownSec === 0 && match.phase === 'head_start' && lastTickSecRef.current !== 0) {
      lastTickSecRef.current = 0
      playCountdownTick(true)
      gameHaptic('ability')
    }
  }, [countdownSec, match?.phase, match])

  // Smooth dead-reckoning positions computed once per 1s UI heartbeat for fluid movement between server pings
  const predictedPlayers = useMemo(() => {
    if (!match) return []
    return match.players.map(p => {
      if (p.userId === currentUserId || p.status !== 'active' || p.lat === null || p.lng === null) {
        return p
      }
      const pred = predictPlayerPosition(
        {
          lat: p.lat,
          lng: p.lng,
          speedMps: p.speedMps ?? null,
          headingDeg: p.headingDeg,
          positionUpdatedAt: p.positionUpdatedAt,
        },
        alignedNowMs,
      )
      return { ...p, lat: pred.lat, lng: pred.lng }
    })
  }, [match, currentUserId, alignedNowMs])

  // Priority target vector for 3D map line + live turn-by-turn guidance card
  const targetNav = useMemo(() => {
    const navFix = livePdrFix ?? selfFix
    if (!match || !navFix || match.phase === 'ended' || match.phase === 'cancelled') return null
    if (!insideZone) {
      const vec = computeTargetVector(navFix.lat, navFix.lng, match.centerLat, match.centerLng)
      return {
        label: 'Safe Zone Center',
        lat: match.centerLat,
        lng: match.centerLng,
        ...vec,
        cue: turnDirectionLabel(vec.bearingDeg, navFix.headingDeg),
      }
    }
    if (match.myRole === 'hunter') {
      const visibleRunners = predictedPlayers.filter(
        p => p.role === 'runner' && p.status === 'active' && p.lat !== null && p.lng !== null,
      )
      if (visibleRunners.length > 0) {
        let best = visibleRunners[0]
        let bestDist = computeTargetVector(navFix.lat, navFix.lng, best.lat!, best.lng!).distanceM
        for (const r of visibleRunners.slice(1)) {
          const d = computeTargetVector(navFix.lat, navFix.lng, r.lat!, r.lng!).distanceM
          if (d < bestDist) {
            best = r
            bestDist = d
          }
        }
        const vec = computeTargetVector(navFix.lat, navFix.lng, best.lat!, best.lng!)
        return {
          label: `Target: ${best.displayName}`,
          lat: best.lat!,
          lng: best.lng!,
          ...vec,
          cue: turnDirectionLabel(vec.bearingDeg, navFix.headingDeg),
        }
      }
      if (match.clues.length > 0) {
        const clue = match.clues[0]
        const vec = computeTargetVector(navFix.lat, navFix.lng, clue.lat, clue.lng)
        return {
          label: clue.label,
          lat: clue.lat,
          lng: clue.lng,
          ...vec,
          cue: turnDirectionLabel(vec.bearingDeg, navFix.headingDeg),
        }
      }
    } else {
      const nextObj = match.objectives.find(o => o.status === 'active')
      if (nextObj) {
        const vec = computeTargetVector(navFix.lat, navFix.lng, nextObj.lat, nextObj.lng)
        return {
          label: `Objective: ${nextObj.title}`,
          lat: nextObj.lat,
          lng: nextObj.lng,
          ...vec,
          cue: turnDirectionLabel(vec.bearingDeg, navFix.headingDeg),
        }
      }
    }
    return null
  }, [match, predictedPlayers, livePdrFix, selfFix, insideZone])

  const mapMarkers: MapPlayerMarker[] = useMemo(
    () =>
      predictedPlayers
        .filter(p => p.userId !== currentUserId && p.status === 'active' && p.lat !== null && p.lng !== null)
        .map(p => ({
          id: p.userId,
          label: p.displayName.split(' ')[0] + (p.isBounty ? ' ★' : ''),
          lat: p.lat!,
          lng: p.lng!,
          kind: p.role === match?.myRole ? 'teammate' : p.role,
          headingDeg: p.headingDeg,
        })),
    [predictedPlayers, currentUserId, match?.myRole],
  )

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

  const activeRunners = useMemo(
    () => predictedPlayers.filter(p => p.role === 'runner' && p.status === 'active'),
    [predictedPlayers],
  )
  const ghostRemSec = cooldownSecondsRemaining(match?.myGhostUntil ?? null, alignedNowMs)

  // Quick-reach context checks so player sees 1-tap Tag / Claim without opening drawers
  const inRangeRunner = useMemo(() => {
    if (
      !match ||
      match.myRole !== 'hunter' ||
      match.myStatus !== 'active' ||
      match.phase === 'head_start' ||
      !selfFix
    ) {
      return null
    }
    for (const r of activeRunners) {
      if (r.lat === null || r.lng === null) continue
      const d = computeTargetVector(selfFix.lat, selfFix.lng, r.lat, r.lng).distanceM
      if (d <= match.captureRadiusM + 8) return { runner: r, distM: d }
    }
    return null
  }, [match, activeRunners, selfFix])

  const claimableObjective = useMemo(() => {
    if (!match || match.myStatus !== 'active' || !selfFix) return null
    for (const o of match.objectives) {
      if (o.status !== 'active') continue
      const d = computeTargetVector(selfFix.lat, selfFix.lng, o.lat, o.lng).distanceM
      if (d <= o.radiusM + 10) return { objective: o, distM: d }
    }
    return null
  }, [match, selfFix])

  // Single concise highest-priority status pill (never stack multiple clunky alert banners!)
  const singleStatusPill = useMemo(() => {
    if (!match) return null
    if (!insideZone && match.myStatus === 'active') {
      return {
        tone: 'danger' as const,
        icon: 'alert' as const,
        text: `Outside Safe Zone (${match.currentSafeRadiusM}m) · Head inward`,
      }
    }
    if (gpsError) {
      return {
        tone: 'warn' as const,
        icon: 'alert' as const,
        text: gpsError,
      }
    }
    if (sourceDivergence?.hasConflict && sourceDivergence.resolvedBy === 'awaiting_gnss') {
      return {
        tone: 'warn' as const,
        icon: 'alert' as const,
        text: `GPS sources diverge (${sourceDivergence.maxDistanceMeters}m) · Waiting for satellites`,
      }
    }
    if (!isOnline || queuedFixesCount > 0) {
      return {
        tone: 'warn' as const,
        icon: 'offline' as const,
        text: !isOnline ? 'Offline · Caching GPS updates' : 'Reconnecting · Syncing GPS…',
      }
    }
    if (ghostRemSec > 0) {
      return {
        tone: 'stealth' as const,
        icon: 'ghost' as const,
        text: `Ghost Stealth · ${ghostRemSec}s`,
      }
    }
    if (match.phase === 'head_start') {
      return {
        tone: 'neutral' as const,
        icon: 'timer' as const,
        text:
          match.myRole === 'hunter'
            ? `Head Start · Hunt begins in ${countdownSec}s`
            : `Head Start · Get into cover (${countdownSec}s)`,
      }
    }
    if (match.phase === 'final_hunt') {
      return {
        tone: 'danger' as const,
        icon: 'alert' as const,
        text: 'FINAL HUNT · All runner signals active',
      }
    }
    return null
  }, [
    match,
    insideZone,
    gpsError,
    sourceDivergence,
    isOnline,
    queuedFixesCount,
    ghostRemSec,
    countdownSec,
  ])

  const diagnosticPins: MapDiagnosticPin[] = useMemo(() => {
    if (!showDiagOverlay) return []
    const pins: MapDiagnosticPin[] = []
    if (rawSourcesMap.GNSS_GPS) {
      pins.push({
        id: 'raw-gnss',
        label: 'Raw GNSS',
        kind: 'raw_gnss',
        lat: rawSourcesMap.GNSS_GPS.lat,
        lng: rawSourcesMap.GNSS_GPS.lng,
        accuracyM: rawSourcesMap.GNSS_GPS.accuracyM,
        color: '#22c55e',
      })
    }
    if (rawSourcesMap.FUSED) {
      pins.push({
        id: 'raw-fused',
        label: 'Raw Fused',
        kind: 'raw_fused',
        lat: rawSourcesMap.FUSED.lat,
        lng: rawSourcesMap.FUSED.lng,
        accuracyM: rawSourcesMap.FUSED.accuracyM,
        color: '#38bdf8',
      })
    }
    if (rawSourcesMap.NETWORK) {
      pins.push({
        id: 'raw-network',
        label: 'Raw Network',
        kind: 'raw_network',
        lat: rawSourcesMap.NETWORK.lat,
        lng: rawSourcesMap.NETWORK.lng,
        accuracyM: rawSourcesMap.NETWORK.accuracyM,
        color: '#ef4444',
      })
    }
    if (rawSourcesMap.BROWSER) {
      pins.push({
        id: 'raw-browser',
        label: 'Raw Browser',
        kind: 'raw_browser',
        lat: rawSourcesMap.BROWSER.lat,
        lng: rawSourcesMap.BROWSER.lng,
        accuracyM: rawSourcesMap.BROWSER.accuracyM,
        color: '#eab308',
      })
    }
    if (selfFix) {
      pins.push({
        id: 'filtered',
        label: 'Filtered',
        kind: 'filtered',
        lat: selfFix.lat,
        lng: selfFix.lng,
        accuracyM: selfFix.accuracyM,
        color: '#a855f7',
      })
    }
    if (livePdrFix) {
      pins.push({
        id: 'pdr',
        label: 'PDR Est',
        kind: 'pdr',
        lat: livePdrFix.lat,
        lng: livePdrFix.lng,
        accuracyM: livePdrFix.accuracyM,
        color: '#f97316',
      })
    }
    return pins
  }, [showDiagOverlay, rawSourcesMap, selfFix, livePdrFix])

  const serverSelfCoord = useMemo(() => {
    const me = match?.players.find(p => p.userId === currentUserId)
    if (!me) return null
    return {
      lat: me.lat,
      lng: me.lng,
      accuracyM: me.accuracyM,
      source: me.source ?? null,
      quality: me.quality ?? null,
      updatedAt: me.positionUpdatedAt,
    }
  }, [match?.players, currentUserId])

  const runExclusiveAction = async (key: string, fn: () => Promise<void>) => {
    if (actionMutexRef.current) return
    actionMutexRef.current = true
    setBusyKey(key)
    try {
      await fn()
    } finally {
      actionMutexRef.current = false
      setBusyKey(null)
    }
  }

  const triggerAbility = (key: GameAbilityKey) =>
    void runExclusiveAction(key, async () => {
      if (!match) return
      try {
        const res = await db.useMatchAbility(match.id, key)
        applySnapshot(
          res.match,
          res.cooldownUntil ? { ...cooldowns, [key]: res.cooldownUntil } : undefined,
          ++pullSeqRef.current,
        )
        playAbilitySfx(key)
        gameHaptic('ability')
        if (key === 'radar_pulse' || key === 'area_scan' || key === 'footprint_scanner') {
          setSonarSeq(s => s + 1)
        }
        if (res.message) notify(res.message)
      } catch (err) {
        notify(db.friendlyMessage(err))
      }
    })

  const triggerCapture = (targetUserId: string) =>
    void runExclusiveAction(`cap:${targetUserId}`, async () => {
      if (!match) return
      try {
        // Push freshest local fix immediately if available so server distance check matches UI
        if (selfFix) {
          await db.updateMatchGps(match.id, selfFix).catch(() => undefined)
        }
        const next = await db.attemptMatchCapture(match.id, targetUserId)
        applySnapshot(next, undefined, ++pullSeqRef.current)
        playCaptureSfx()
        gameHaptic('capture')
        notify('Runner captured!')
      } catch (err) {
        notify(db.friendlyMessage(err))
      }
    })

  const triggerObjective = (objectiveId: string) =>
    void runExclusiveAction(`obj:${objectiveId}`, async () => {
      if (!match) return
      try {
        if (selfFix) {
          await db.updateMatchGps(match.id, selfFix).catch(() => undefined)
        }
        const res = await db.completeMatchObjective(match.id, objectiveId)
        applySnapshot(res.match, undefined, ++pullSeqRef.current)
        playObjectiveSfx()
        gameHaptic('capture')
        if (res.message) notify(res.message)
      } catch (err) {
        notify(db.friendlyMessage(err))
      }
    })

  const handleEmergencyExit = () =>
    void runExclusiveAction('exit', async () => {
      if (!match) return
      try {
        await db.emergencyExitMatch(match.id)
        clearActiveGameSession()
        setBackGuardSheetOpen(false)
        notify('Exited match safely — GPS sharing stopped.')
        onFinishedExit()
      } catch (err) {
        notify(db.friendlyMessage(err))
      }
    })

  const handleHostCancel = () =>
    void runExclusiveAction('cancel', async () => {
      if (!match) return
      try {
        const next = await db.cancelMatchAsHost(match.id)
        clearActiveGameSession()
        setBackGuardSheetOpen(false)
        applySnapshot(next, undefined, ++pullSeqRef.current)
        notify('Match cancelled for all players.')
      } catch (err) {
        notify(db.friendlyMessage(err))
      }
    })

  if (!match) {
    return (
      <div className="games-stack" aria-busy="true">
        <div className="games-skel games-skel-map" />
        <div className="games-skel games-skel-row" />
      </div>
    )
  }

  // Post-Match Results & Rewards View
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
                  <AvatarImage
                    src={p.avatarUrl}
                    alt={p.displayName}
                    className="games-avatar-img"
                    fallback={<span className="games-avatar-fallback">{db.initialsFor(p.displayName)}</span>}
                  />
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

        <button
          type="button"
          className="games-cta-primary"
          onClick={() => {
            clearActiveGameSession()
            onFinishedExit()
          }}
        >
          Return to CAMPUS Games
        </button>
      </div>
    )
  }

  // Mandatory In-Match GPS Lockout if player disabled Location Services or Permission mid-match
  if (gpsLockedOut && match.myStatus === 'active') {
    return (
      <div className="games-stack">
        <GpsRequiredGate
          state={gpsGateState}
          reason={gpsError ?? undefined}
          title="GPS Signal Required to Continue Match"
          onGranted={res => {
            setGpsGateState(res.state)
            setGpsLockedOut(false)
            setGpsError(null)
            if (res.fix) {
              setSelfFix(res.fix)
              void dispatchGpsFix(res.fix)
            }
          }}
        />
        <button
          type="button"
          className="games-cta-secondary"
          disabled={busyKey === 'exit'}
          onClick={handleEmergencyExit}
        >
          <LogOut size={14} /> Leave Match Safely
        </button>
      </div>
    )
  }

  const abilities = match.myRole === 'hunter' ? HUNTER_ABILITIES : RUNNER_ABILITIES
  const visualSelfFix = livePdrFix ?? selfFix
  const activeObjectivesCount = match.objectives.filter(o => o.status === 'active').length
  const envStatus = visualSelfFix
    ? classifyPlayerEnvironment({
        accuracyM: visualSelfFix.accuracyM,
        provider: visualSelfFix.provider,
        source: visualSelfFix.source,
        usedSatellites: visualSelfFix.usedSatellites,
        avgCn0DbHz: visualSelfFix.avgCn0DbHz,
        elevationDeltaM: imuMeta.elevationDeltaM,
        lightLux: imuMeta.lightLux,
        inPocket: imuMeta.inPocket,
        isEstimated: visualSelfFix.isEstimated,
        isMock: visualSelfFix.isMock,
        coarseOnly: visualSelfFix.coarseOnly,
        ageMs: visualSelfFix.ageMs,
      })
    : null

  return (
    <div
      className={`games-live-fullscreen ${!insideZone && match.myStatus === 'active' ? 'zone-danger' : ''} ${ghostRemSec > 0 ? 'ghost-active' : ''}`}
      data-no-page-swipe="true"
    >
      {/* Edge-to-Edge 3D Live Map Canvas */}
      <div className="games-fs-map-layer">
        <Suspense fallback={<div className="games-skel games-skel-map" style={{ height: '100%' }} />}>
          <TacticalMap3D
            centerLat={match.centerLat}
            centerLng={match.centerLng}
            boundaryRadiusM={match.initialRadiusM}
            safeRadiusM={match.currentSafeRadiusM}
            height="100%"
            followSelf
            selfFix={visualSelfFix}
            showDiagnosticsOverlay={showDiagOverlay}
            diagnosticPins={diagnosticPins}
            radarSweepKey={sonarSeq}
            markers={mapMarkers}
            objectives={mapObjectives}
            clues={mapClues}
            targetCoord={targetNav ? { lat: targetNav.lat, lng: targetNav.lng } : null}
            onMapError={msg => notify(msg)}
          />
        </Suspense>
      </div>
      <div className="games-fs-vignette" aria-hidden="true" />

      {/* Top Floating Translucent Status Strip */}
      <header className="games-fs-top">
        <div className="games-fs-top-row">
          <div className="games-fs-top-left">
            <span className={`games-fs-role-pill ${match.myRole}`}>
              {match.myRole === 'hunter' ? <Crosshair size={13} /> : <Shield size={13} />}
              <span>{match.myRole.toUpperCase()}</span>
              <i className="games-fs-sep">·</i>
              <Users size={12} />
              <span>{activeRunners.length}/{match.players.length}</span>
            </span>

            <button
              type="button"
              className={`games-fs-gps-chip ${envStatus && !envStatus.isPoorSignal ? 'ok' : ''}`}
              onClick={() => setDiagOpen(true)}
              title="Open GPS & Sensor Diagnostics"
            >
              <span className="games-fs-gps-dot" aria-hidden="true" />
              {envStatus ? envStatus.label : 'GNSS…'}
            </button>
          </div>

          <div className="games-fs-top-right">
            <MatchCountdownClock
              phase={match.phase}
              huntStartsAt={match.huntStartsAt}
              endsAt={match.endsAt}
              clockOffsetMs={clockOffsetMs}
            />
            <button
              type="button"
              className={`games-fs-icon-btn ${sfxMuted ? 'muted' : ''}`}
              onClick={() => setSfxMuted(setGameSfxMuted(!sfxMuted))}
              title={sfxMuted ? 'Unmute tactical sound effects' : 'Mute tactical sound effects'}
              aria-label={sfxMuted ? 'Unmute sound effects' : 'Mute sound effects'}
            >
              {sfxMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
            </button>
            {onMinimizeMatch && (
              <button
                type="button"
                className="games-fs-icon-btn"
                onClick={onMinimizeMatch}
                title="Minimize HUD (keep match active)"
                aria-label="Minimize match HUD"
              >
                <Minimize2 size={15} />
              </button>
            )}
            <button
              type="button"
              className="games-fs-icon-btn"
              onClick={() => setBackGuardSheetOpen(true)}
              title="Match controls & exit"
              aria-label="Match controls"
            >
              <ShieldAlert size={15} />
            </button>
          </div>
        </div>

        {/* Single Minimal Priority Status Pill OR Turn Vector Pill */}
        {singleStatusPill ? (
          <div
            className={`games-fs-status-pill ${singleStatusPill.tone}`}
            role={singleStatusPill.tone === 'danger' ? 'alert' : 'status'}
          >
            {singleStatusPill.icon === 'offline' ? (
              <WifiOff size={13} />
            ) : singleStatusPill.icon === 'ghost' ? (
              <EyeOff size={13} />
            ) : singleStatusPill.icon === 'timer' ? (
              <Timer size={13} />
            ) : (
              <AlertTriangle size={13} />
            )}
            <span>{singleStatusPill.text}</span>
          </div>
        ) : targetNav ? (
          <div className="games-fs-nav-pill">
            <Navigation
              size={13}
              style={{
                transform: `rotate(${Math.round(targetNav.bearingDeg - (visualSelfFix?.headingDeg ?? 0))}deg)`,
              }}
            />
            <b>{targetNav.cue} · {formatDistanceMeters(targetNav.distanceM)}</b>
            <span>{targetNav.label}</span>
          </div>
        ) : null}
      </header>

      {/* Collapsible Compact Legend Pill */}
      {showLegend && (
        <div className="games-fs-legend-card" role="note" aria-label="Map marker legend">
          <span><i style={{ background: '#38bdf8' }} /> You</span>
          <span><i style={{ background: '#3b82f6' }} /> Ally</span>
          <span><i style={{ background: '#f43f5e' }} /> Hunter</span>
          <span><i style={{ background: '#facc15' }} /> Obj</span>
          <span><i style={{ background: '#10b981' }} /> Safe</span>
        </div>
      )}

      {/* Floating Bottom Tactical Dock */}
      <footer className="games-fs-bottom">
        {/* Contextual 1-Tap Action Chip when a target or objective is in immediate range */}
        {(inRangeRunner || claimableObjective) && (
          <div className="games-fs-context-cta-row">
            {inRangeRunner && (
              <button
                type="button"
                className="games-fs-context-btn capture"
                disabled={busyKey === `cap:${inRangeRunner.runner.userId}`}
                onClick={() => triggerCapture(inRangeRunner.runner.userId)}
              >
                <Crosshair size={15} />
                {busyKey === `cap:${inRangeRunner.runner.userId}`
                  ? 'Capturing…'
                  : `Tag ${inRangeRunner.runner.displayName} (${Math.round(inRangeRunner.distM)}m)`}
              </button>
            )}
            {claimableObjective && (
              <button
                type="button"
                className="games-fs-context-btn objective"
                disabled={busyKey === `obj:${claimableObjective.objective.id}`}
                onClick={() => triggerObjective(claimableObjective.objective.id)}
              >
                <Flag size={15} />
                {busyKey === `obj:${claimableObjective.objective.id}`
                  ? 'Claiming…'
                  : `Claim ${claimableObjective.objective.title}`}
              </button>
            )}
          </div>
        )}

        {/* 1-Row Sleek Ability Dock */}
        {match.abilitiesEnabled && match.myStatus === 'active' && (
          <div className="games-fs-abilities" aria-label="Special abilities">
            {abilities.map(ab => {
              const Icon = ABILITY_ICON[ab.key] ?? Zap
              const cdSec = cooldownSecondsRemaining(cooldowns[ab.key], alignedNowMs)
              const lockedByHeadStart = match.phase === 'head_start' && match.myRole === 'hunter'
              return (
                <button
                  key={ab.key}
                  type="button"
                  className={`games-fs-ability-btn ${cdSec > 0 ? 'cooling' : ''}`}
                  disabled={cdSec > 0 || lockedByHeadStart || busyKey === ab.key}
                  onClick={() => triggerAbility(ab.key)}
                  title={`${ab.label}: ${ab.shortHint}`}
                >
                  <Icon size={16} />
                  <b>{ab.label}</b>
                  <small>{cdSec > 0 ? `${cdSec}s` : 'Ready'}</small>
                </button>
              )
            })}
          </div>
        )}

        {/* Minimal Expandable Sheet Switchers */}
        <div className="games-fs-utility-bar">
          {match.myRole === 'hunter' && (
            <button
              type="button"
              className={`games-fs-util-pill ${drawerTab === 'targets' ? 'on' : ''}`}
              onClick={() => setDrawerTab(t => (t === 'targets' ? null : 'targets'))}
            >
              <Crosshair size={13} /> Targets ({activeRunners.length})
            </button>
          )}
          <button
            type="button"
            className={`games-fs-util-pill ${drawerTab === 'objectives' ? 'on' : ''}`}
            onClick={() => setDrawerTab(t => (t === 'objectives' ? null : 'objectives'))}
          >
            <Flag size={13} /> Checkpoints ({activeObjectivesCount})
          </button>
          <button
            type="button"
            className={`games-fs-util-pill ${drawerTab === 'log' ? 'on' : ''}`}
            onClick={() => setDrawerTab(t => (t === 'log' ? null : 'log'))}
          >
            <Skull size={13} /> Log
          </button>
          <button
            type="button"
            className={`games-fs-util-pill ${showLegend ? 'on' : ''}`}
            onClick={() => setShowLegend(v => !v)}
            aria-label="Toggle map legend"
          >
            Keys
          </button>
          <button
            type="button"
            className={`games-fs-util-pill ${diagOpen || showDiagOverlay ? 'on' : ''}`}
            onClick={() => setDiagOpen(true)}
            aria-label="Open GPS Diagnostics"
          >
            GPS Diag
          </button>
        </div>
      </footer>

      {/* Expandable Half-Sheet Drawer for Targets / Checkpoints / Match Log */}
      {drawerTab && (
        <div
          className="games-fs-drawer-backdrop"
          onClick={() => setDrawerTab(null)}
        >
          <section
            className="games-fs-drawer"
            onClick={e => e.stopPropagation()}
            aria-label={drawerTab}
          >
            <header className="games-fs-drawer-head">
              <b>
                {drawerTab === 'targets'
                  ? `Capture Targets (${match.captureRadiusM}m range)`
                  : drawerTab === 'objectives'
                    ? 'Field Checkpoints'
                    : `Match Feed · ${match.currentSafeRadiusM}m safe ring`}
              </b>
              <button
                type="button"
                className="games-fs-icon-btn"
                onClick={() => setDrawerTab(null)}
                aria-label="Close panel"
              >
                <X size={15} />
              </button>
            </header>

            <div className="games-fs-drawer-body">
              {drawerTab === 'targets' && (
                match.phase === 'head_start' ? (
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
                            className="games-cta-primary games-xs-btn"
                            disabled={busyKey === `cap:${r.userId}` || (!inRange && r.lat !== null)}
                            onClick={() => triggerCapture(r.userId)}
                          >
                            {busyKey === `cap:${r.userId}` ? 'Verifying…' : 'Tag'}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )
              )}

              {drawerTab === 'objectives' && (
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
                            className="games-cta-secondary games-xs-btn"
                            disabled={busyKey === `obj:${obj.id}`}
                            onClick={() => triggerObjective(obj.id)}
                          >
                            Claim
                          </button>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}

              {drawerTab === 'log' && (
                <ul className="games-event-feed">
                  {match.events.slice(0, 12).map(ev => (
                    <li key={ev.id}>
                      <span>{String(ev.payload.message ?? ev.eventType.replace(/_/g, ' '))}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </div>
      )}

      {backGuardSheetOpen && (
        <div
          className="games-back-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Match protection controls"
          onClick={() => setBackGuardSheetOpen(false)}
        >
          <section
            className="games-back-sheet"
            onClick={e => e.stopPropagation()}
          >
            <div className="games-back-sheet-handle" aria-hidden="true" />
            <div className="games-back-sheet-head">
              <span className="games-eyebrow">MATCH ACTIVE · ANTI-EXIT SHIELD</span>
              <h3>Stay in your live Manhunt?</h3>
              <p>
                Hardware back presses are shielded during gameplay so pocket taps or accidental swipes never disconnect you.
              </p>
            </div>

            <div className="games-back-sheet-actions">
              <button
                type="button"
                className="games-cta-primary"
                onClick={() => setBackGuardSheetOpen(false)}
              >
                <Shield size={16} /> Keep Playing
              </button>
              {onMinimizeMatch && (
                <button
                  type="button"
                  className="games-cta-secondary"
                  onClick={() => {
                    setBackGuardSheetOpen(false)
                    onMinimizeMatch()
                  }}
                >
                  <Minimize2 size={15} /> Minimize HUD (Stay in Match)
                </button>
              )}
              {!confirmExitOpen ? (
                <button
                  type="button"
                  className="games-cta-secondary games-sheet-exit-trigger"
                  onClick={() => setConfirmExitOpen(true)}
                >
                  <ShieldAlert size={15} /> Need to Leave or Cancel Match…
                </button>
              ) : (
                <div className="games-back-sheet-danger-group">
                  <button
                    type="button"
                    className="games-cta-secondary games-danger-btn"
                    disabled={busyKey === 'exit'}
                    onClick={handleEmergencyExit}
                  >
                    <LogOut size={15} /> Confirm: Leave Match Safely
                  </button>
                  {isHost && (
                    <button
                      type="button"
                      className="games-cta-secondary games-danger-btn"
                      disabled={busyKey === 'cancel'}
                      onClick={handleHostCancel}
                    >
                      <XCircle size={15} /> Confirm: Cancel Match for All
                    </button>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      <LocationDiagnosticsDrawer
        open={diagOpen}
        onClose={() => setDiagOpen(false)}
        permissionState={gpsGateState}
        gpsError={gpsError}
        realtimeStatus={realtimeStatus}
        isOnline={isOnline}
        queuedFixesCount={queuedFixesCount}
        rawLatest={rawLatestFix}
        rawBySource={rawSourcesMap}
        filteredFix={selfFix}
        pdrFix={livePdrFix}
        divergence={sourceDivergence}
        serverSelfCoord={serverSelfCoord}
        imuMeta={imuMeta}
        syncTelemetry={syncTelemetry}
        showMapOverlay={showDiagOverlay}
        onToggleMapOverlay={() => setShowDiagOverlay(v => !v)}
        onTriggerReaudit={() => void runCompulsoryGpsAudit()}
      />
    </div>
  )
}
