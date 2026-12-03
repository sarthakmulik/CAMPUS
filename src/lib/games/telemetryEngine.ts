/**
 * Precision Multi-Sensor Positioning & Telemetry Engine for CAMPUS Games:
 *  1. 2D Bayesian Kalman Filter + Zero-Velocity Stationary Lock (`stepGpsKalmanFilter`)
 *     — rejects coarse cell-tower jumps once satellite GPS locks in,
 *     — NEVER traps a cold-start coarse/network fix via teleport rejection when true
 *       hardware GNSS ("gps" / improved precision) arrives 500-600m away!
 *  2. Multi-Fix Teleport Recovery (2 coherent fixes at a new spot cleanly recover)
 *  3. Outlier / Multipath Spike Filter (`filterGpsSample`)
 *  4. Adaptive Uber/Zomato/Blinkit Distance & Corner Upload Gate (`shouldPublishGpsFix`)
 *  5. Damped Dead-Reckoning Predictor (`predictPlayerPosition`)
 */
import { projectPointMeters } from './geo'
import {
  classifyLocationQuality,
  isValidWgs84Coordinate,
  resolveLocationSource,
  STALE_LOCATION_AGE_MS,
  toUnifiedLocationSample,
  type LocationSource,
  type UnifiedLocationSample,
} from './locationContract'
import {
  selectBestLocationSource,
  SOURCE_DIVERGENCE_THRESHOLD_M,
  type SourceDivergenceReport,
} from './qualityEngine'
import { bearingDegrees, haversineMeters } from './registry'
import type { GpsFix, GpsProviderTag } from './geolocation'

const MAX_PLAUSIBLE_SPEED_MPS = 42
const STATIONARY_NOISE_M = 4.5
const MAX_PREDICT_HORIZON_SEC = 4.5
const VELOCITY_DECAY_PER_SEC = 0.86
const KALMAN_PROCESS_NOISE_M2_PER_SEC = 3.2

export type FilterSampleResult =
  | { accepted: true; fix: GpsFix }
  | { accepted: false; reason: 'inaccurate_spike' | 'teleport_spike' | 'stationary_jitter' }

export type GpsKalmanFilterState = {
  lat: number
  lng: number
  varianceM2: number
  bestAccuracyM: number
  timestamp: number
  headingDeg: number | null
  speedMps: number | null
  stationaryLocked: boolean
  coherentMoveStreak: number
  provider: GpsProviderTag | undefined
  usedSatellites: number | null
  sampleCount: number
  teleportCandidateLat: number | null
  teleportCandidateLng: number | null
  teleportStreak: number
}

export function createGpsKalmanFilter(): { state: GpsKalmanFilterState | null } {
  return { state: null }
}

/**
 * Bayesian 2D Kalman + ZUPT (Zero-Velocity Update) + GNSS Upgrade Snap filter:
 * - Cold-start cell/Wi-Fi fixes (e.g. 500-600m off) are IMMEDIATELY replaced as soon as
 *   true satellite "gps" or significantly higher-accuracy fixes arrive!
 * - Eliminates phantom 3-10m GPS drift while standing completely still.
 */
export function stepGpsKalmanFilter(
  prevState: GpsKalmanFilterState | null,
  raw: GpsFix,
): { state: GpsKalmanFilterState | null; fix: GpsFix; emitted: boolean; reason: string } {
  if (!isValidWgs84Coordinate(raw.lat, raw.lng) || !Number.isFinite(raw.accuracyM)) {
    return { state: prevState, fix: raw, emitted: false, reason: 'invalid_coords' }
  }
  if (raw.isMock) {
    return { state: prevState, fix: raw, emitted: false, reason: 'mock_rejected' }
  }

  const resolvedSource = resolveLocationSource(raw)
  const clampedAcc = Math.max(2, Math.min(2500, Number.isFinite(raw.accuracyM) ? raw.accuracyM : 35))
  const rawSats = raw.usedSatellites ?? null
  const rawAgeMs = typeof raw.ageMs === 'number' && Number.isFinite(raw.ageMs) ? raw.ageMs : 0
  const quality = classifyLocationQuality({
    latitude: raw.lat,
    longitude: raw.lng,
    accuracyMeters: clampedAcc,
    source: resolvedSource,
    ageMs: rawAgeMs,
    satellitesUsed: rawSats,
    isMock: Boolean(raw.isMock),
    isEstimated: Boolean(raw.isEstimated),
    coarseOnly: Boolean(raw.coarseOnly),
  })

  if (!prevState) {
    const initial: GpsKalmanFilterState = {
      lat: raw.lat,
      lng: raw.lng,
      varianceM2: clampedAcc * clampedAcc,
      bestAccuracyM: clampedAcc,
      timestamp: raw.timestamp,
      headingDeg: raw.headingDeg,
      speedMps: raw.speedMps ?? 0,
      stationaryLocked: true,
      coherentMoveStreak: 0,
      provider: raw.provider,
      usedSatellites: rawSats,
      sampleCount: 1,
      teleportCandidateLat: null,
      teleportCandidateLng: null,
      teleportStreak: 0,
    }
    return {
      state: initial,
      fix: { ...raw, accuracyM: clampedAcc, source: resolvedSource, quality, speedMps: raw.speedMps ?? 0 },
      emitted: true,
      reason: 'initial_lock',
    }
  }

  // Never let a stale cached fix overwrite a fresher existing fix
  if (rawAgeMs > STALE_LOCATION_AGE_MS && raw.timestamp <= prevState.timestamp) {
    return { state: prevState, fix: raw, emitted: false, reason: 'stale_rejected' }
  }

  const dtSec = Math.max(0.2, (raw.timestamp - prevState.timestamp) / 1000)

  // Drop low-precision network/cell bounce completely once we hold a clean satellite fix
  if (prevState.bestAccuracyM <= 25 && (raw.provider === 'network' || resolvedSource === 'NETWORK' || clampedAcc > 85) && dtSec < 45) {
    return { state: prevState, fix: raw, emitted: false, reason: 'inaccurate_spike' }
  }

  const movedFromAnchorM = haversineMeters(prevState.lat, prevState.lng, raw.lat, raw.lng)

  // Critical GNSS Upgrade Snap:
  // If we previously only had a coarse/network/fused/web warmup fix and now a hardware "gps"
  // satellite fix OR dramatically tighter accuracy arrives (even 500-800m away!), SNAP IMMEDIATELY!
  const upgradedToSatellite = raw.provider === 'gps' && prevState.provider !== 'gps' && (rawSats === null || rawSats >= 4)
  const upgradedPrecision =
    (prevState.bestAccuracyM > 30 && clampedAcc <= 25) ||
    (clampedAcc <= prevState.bestAccuracyM * 0.55 && clampedAcc <= 35)
  const gainedSatellites = rawSats !== null && rawSats >= 5 && (prevState.usedSatellites ?? 0) < 4

  if ((upgradedToSatellite || upgradedPrecision || gainedSatellites) && movedFromAnchorM > 12) {
    const snapped: GpsKalmanFilterState = {
      lat: raw.lat,
      lng: raw.lng,
      varianceM2: clampedAcc * clampedAcc,
      bestAccuracyM: clampedAcc,
      timestamp: raw.timestamp,
      headingDeg: raw.headingDeg ?? prevState.headingDeg,
      speedMps: raw.speedMps ?? 0,
      stationaryLocked: true,
      coherentMoveStreak: 0,
      provider: raw.provider ?? prevState.provider,
      usedSatellites: rawSats ?? prevState.usedSatellites,
      sampleCount: prevState.sampleCount + 1,
      teleportCandidateLat: null,
      teleportCandidateLng: null,
      teleportStreak: 0,
    }
    return {
      state: snapped,
      fix: { ...raw, accuracyM: clampedAcc, source: resolvedSource, quality },
      emitted: true,
      reason: 'gnss_upgrade_snap',
    }
  }

  // Teleport / tunnel-exit / BSSID-offset recovery protection:
  // Block single wild glitches when holding a tight lock, but ALWAYS recover cleanly on
  // 2 consecutive coherent fixes in the new spot!
  if (dtSec >= 0.8 && movedFromAnchorM / dtSec > MAX_PLAUSIBLE_SPEED_MPS && prevState.sampleCount >= 3 && prevState.bestAccuracyM <= 25) {
    const nearCandidate =
      prevState.teleportCandidateLat !== null &&
      prevState.teleportCandidateLng !== null &&
      haversineMeters(prevState.teleportCandidateLat, prevState.teleportCandidateLng, raw.lat, raw.lng) <= 80

    const nextStreak = nearCandidate ? prevState.teleportStreak + 1 : 1
    if (nextStreak >= 2 && clampedAcc <= 65 && raw.provider !== 'network') {
      const recovered: GpsKalmanFilterState = {
        lat: raw.lat,
        lng: raw.lng,
        varianceM2: clampedAcc * clampedAcc,
        bestAccuracyM: clampedAcc,
        timestamp: raw.timestamp,
        headingDeg: raw.headingDeg ?? prevState.headingDeg,
        speedMps: raw.speedMps ?? 0,
        stationaryLocked: false,
        coherentMoveStreak: 2,
        provider: raw.provider ?? prevState.provider,
        usedSatellites: rawSats ?? prevState.usedSatellites,
        sampleCount: prevState.sampleCount + 1,
        teleportCandidateLat: null,
        teleportCandidateLng: null,
        teleportStreak: 0,
      }
      return {
        state: recovered,
        fix: { ...raw, accuracyM: clampedAcc, source: resolvedSource, quality },
        emitted: true,
        reason: 'teleport_recovered',
      }
    }

    return {
      state: {
        ...prevState,
        teleportCandidateLat: raw.lat,
        teleportCandidateLng: raw.lng,
        teleportStreak: nextStreak,
      },
      fix: raw,
      emitted: false,
      reason: 'teleport_spike',
    }
  }

  // Adaptive ZUPT lock radius scales cleanly with satellite accuracy (4.2m outdoors .. 13m under trees)
  const zuptEnvelopeM = Math.max(4.2, Math.min(13.0, clampedAcc * 0.62))
  const hardwareMoving = raw.speedMps !== null && Number.isFinite(raw.speedMps) && raw.speedMps >= 0.9
  const significantlyClearer = clampedAcc <= prevState.bestAccuracyM * 0.7 && clampedAcc <= 14

  if (movedFromAnchorM < zuptEnvelopeM && !hardwareMoving) {
    if (!significantlyClearer) {
      const honestAccM = Math.max(Math.round(clampedAcc * 0.68), Math.round(Math.sqrt(prevState.varianceM2)))
      return {
        state: {
          ...prevState,
          timestamp: raw.timestamp,
          speedMps: 0,
          stationaryLocked: true,
          coherentMoveStreak: 0,
          usedSatellites: rawSats ?? prevState.usedSatellites,
          provider: raw.provider ?? prevState.provider,
          sampleCount: prevState.sampleCount + 1,
          teleportCandidateLat: null,
          teleportStreak: 0,
        },
        fix: {
          ...raw,
          lat: prevState.lat,
          lng: prevState.lng,
          accuracyM: honestAccM,
          source: resolvedSource,
          quality: classifyLocationQuality({
            latitude: prevState.lat,
            longitude: prevState.lng,
            accuracyMeters: honestAccM,
            source: resolvedSource,
            ageMs: rawAgeMs,
            satellitesUsed: rawSats ?? prevState.usedSatellites,
            isMock: Boolean(raw.isMock),
            isEstimated: Boolean(raw.isEstimated),
            coarseOnly: Boolean(raw.coarseOnly),
          }),
          headingDeg: raw.headingDeg ?? prevState.headingDeg,
          speedMps: 0,
          timestamp: raw.timestamp,
        },
        emitted: false,
        reason: 'stationary_locked',
      }
    }

    const sigmaRaw2 = clampedAcc * clampedAcc
    const gain = Math.min(0.45, prevState.varianceM2 / (prevState.varianceM2 + sigmaRaw2))
    const nextLat = prevState.lat + gain * (raw.lat - prevState.lat)
    const nextLng = prevState.lng + gain * (raw.lng - prevState.lng)
    const minHonestVar = Math.pow(Math.max(2, clampedAcc * 0.68), 2)
    const nextVar = Math.max(minHonestVar, (1 - gain) * prevState.varianceM2)
    const refinedAcc = Math.round(Math.sqrt(nextVar))
    const shiftM = haversineMeters(prevState.lat, prevState.lng, nextLat, nextLng)

    const nextState: GpsKalmanFilterState = {
      lat: nextLat,
      lng: nextLng,
      varianceM2: nextVar,
      bestAccuracyM: Math.min(prevState.bestAccuracyM, clampedAcc),
      timestamp: raw.timestamp,
      headingDeg: raw.headingDeg ?? prevState.headingDeg,
      speedMps: 0,
      stationaryLocked: true,
      coherentMoveStreak: 0,
      provider: raw.provider ?? prevState.provider,
      usedSatellites: rawSats ?? prevState.usedSatellites,
      sampleCount: prevState.sampleCount + 1,
      teleportCandidateLat: null,
      teleportCandidateLng: null,
      teleportStreak: 0,
    }
    return {
      state: nextState,
      fix: {
        ...raw,
        lat: nextLat,
        lng: nextLng,
        accuracyM: refinedAcc,
        source: resolvedSource,
        quality: classifyLocationQuality({
          latitude: nextLat,
          longitude: nextLng,
          accuracyMeters: refinedAcc,
          source: resolvedSource,
          ageMs: rawAgeMs,
          satellitesUsed: nextState.usedSatellites,
          isMock: Boolean(raw.isMock),
          isEstimated: Boolean(raw.isEstimated),
          coarseOnly: Boolean(raw.coarseOnly),
        }),
        headingDeg: nextState.headingDeg,
        speedMps: 0,
        timestamp: raw.timestamp,
      },
      emitted: shiftM >= 1.2 || clampedAcc <= prevState.bestAccuracyM * 0.7,
      reason: 'precision_tightened',
    }
  }

  // Require low-accuracy bounces (>20m) to confirm across 2 samples before breaking lock
  const isFirstWeakExcursion =
    prevState.stationaryLocked &&
    !hardwareMoving &&
    clampedAcc > 20 &&
    movedFromAnchorM < Math.max(16, clampedAcc) &&
    prevState.coherentMoveStreak === 0

  if (isFirstWeakExcursion) {
    const heldAcc = Math.round(Math.sqrt(prevState.varianceM2))
    return {
      state: {
        ...prevState,
        timestamp: raw.timestamp,
        coherentMoveStreak: 1,
      },
      fix: {
        ...raw,
        lat: prevState.lat,
        lng: prevState.lng,
        accuracyM: heldAcc,
        source: resolvedSource,
        quality,
        headingDeg: prevState.headingDeg,
        speedMps: 0,
        timestamp: raw.timestamp,
      },
      emitted: false,
      reason: 'confirming_motion',
    }
  }

  // 2D Kalman motion update
  const propagatedVar = prevState.varianceM2 + dtSec * KALMAN_PROCESS_NOISE_M2_PER_SEC
  const sigmaRaw2 = clampedAcc * clampedAcc
  const kGain = Math.max(0.22, Math.min(0.94, propagatedVar / (propagatedVar + sigmaRaw2)))

  const nextLat = prevState.lat + kGain * (raw.lat - prevState.lat)
  const nextLng = prevState.lng + kGain * (raw.lng - prevState.lng)
  const minHonestVar = Math.pow(Math.max(2, clampedAcc * 0.68), 2)
  const nextVar = Math.max(minHonestVar, (1 - kGain) * propagatedVar)
  const filteredAcc = Math.round(Math.sqrt(nextVar))

  const filteredStepM = haversineMeters(prevState.lat, prevState.lng, nextLat, nextLng)
  const derivedSpeed = filteredStepM >= 0.75 ? Number((filteredStepM / dtSec).toFixed(2)) : 0
  const derivedHeading =
    filteredStepM >= 1.2
      ? bearingDegrees(prevState.lat, prevState.lng, nextLat, nextLng)
      : prevState.headingDeg

  const finalSpeed =
    raw.speedMps !== null && Number.isFinite(raw.speedMps) ? raw.speedMps : derivedSpeed
  const finalHeading =
    raw.headingDeg !== null && Number.isFinite(raw.headingDeg) ? raw.headingDeg : derivedHeading

  const significantMove = filteredStepM >= 0.85

  const nextState: GpsKalmanFilterState = {
    lat: nextLat,
    lng: nextLng,
    varianceM2: nextVar,
    bestAccuracyM: Math.min(prevState.bestAccuracyM, clampedAcc),
    timestamp: raw.timestamp,
    headingDeg: finalHeading,
    speedMps: finalSpeed,
    stationaryLocked: false,
    coherentMoveStreak: prevState.coherentMoveStreak + 1,
    provider: raw.provider ?? prevState.provider,
    usedSatellites: rawSats ?? prevState.usedSatellites,
    sampleCount: prevState.sampleCount + 1,
    teleportCandidateLat: null,
    teleportCandidateLng: null,
    teleportStreak: 0,
  }

  return {
    state: nextState,
    fix: {
      ...raw,
      lat: nextLat,
      lng: nextLng,
      accuracyM: filteredAcc,
      source: resolvedSource,
      quality: classifyLocationQuality({
        latitude: nextLat,
        longitude: nextLng,
        accuracyMeters: filteredAcc,
        source: resolvedSource,
        ageMs: rawAgeMs,
        satellitesUsed: nextState.usedSatellites,
        isMock: Boolean(raw.isMock),
        isEstimated: Boolean(raw.isEstimated),
        coarseOnly: Boolean(raw.coarseOnly),
      }),
      headingDeg: finalHeading,
      speedMps: finalSpeed,
      timestamp: raw.timestamp,
    },
    emitted: significantMove || dtSec >= 10,
    reason: 'kalman_motion',
  }
}

export function deriveMotionFromFixes(prev: GpsFix | null, raw: GpsFix): GpsFix {
  if (!prev) return raw
  const dtSec = (raw.timestamp - prev.timestamp) / 1000
  if (dtSec < 0.8) return raw

  const distM = haversineMeters(prev.lat, prev.lng, raw.lat, raw.lng)
  const derivedSpeed = distM >= STATIONARY_NOISE_M ? distM / dtSec : 0
  const derivedHeading =
    distM >= 3.0 ? bearingDegrees(prev.lat, prev.lng, raw.lat, raw.lng) : prev.headingDeg

  return {
    ...raw,
    speedMps:
      raw.speedMps !== null && Number.isFinite(raw.speedMps)
        ? raw.speedMps
        : Number(derivedSpeed.toFixed(2)),
    headingDeg:
      raw.headingDeg !== null && Number.isFinite(raw.headingDeg)
        ? raw.headingDeg
        : derivedHeading,
  }
}

export function filterGpsSample(prev: GpsFix | null, raw: GpsFix): FilterSampleResult {
  if (!Number.isFinite(raw.lat) || !Number.isFinite(raw.lng)) {
    return { accepted: false, reason: 'inaccurate_spike' }
  }
  if (!prev) {
    return { accepted: true, fix: raw }
  }

  const dtSec = Math.max(0.25, (raw.timestamp - prev.timestamp) / 1000)
  const agePrevSec = dtSec

  if (prev.accuracyM <= 25 && raw.accuracyM > 95 && agePrevSec < 25) {
    return { accepted: false, reason: 'inaccurate_spike' }
  }

  const movedM = haversineMeters(prev.lat, prev.lng, raw.lat, raw.lng)
  const isPrecisionUpgrade = raw.accuracyM <= 22 && raw.accuracyM < prev.accuracyM * 0.65

  if (dtSec >= 1.2 && movedM / dtSec > MAX_PLAUSIBLE_SPEED_MPS && !isPrecisionUpgrade) {
    return { accepted: false, reason: 'teleport_spike' }
  }

  const lockEnvelope = Math.max(STATIONARY_NOISE_M, Math.min(12, raw.accuracyM * 0.6))
  if (movedM < lockEnvelope && raw.accuracyM >= prev.accuracyM * 0.65) {
    return { accepted: false, reason: 'stationary_jitter' }
  }

  return { accepted: true, fix: deriveMotionFromFixes(prev, raw) }
}

export function angularDiffDegrees(a: number, b: number): number {
  const diff = Math.abs((((a - b) % 360) + 540) % 360 - 180)
  return diff
}

export function shouldPublishGpsFix(
  lastUploaded: GpsFix | null,
  current: GpsFix,
  options?: { nearZoneBoundary?: boolean; nowMs?: number },
): { shouldSend: boolean; reason: string } {
  if (!lastUploaded) {
    return { shouldSend: true, reason: 'initial_lock' }
  }

  const nowMs = options?.nowMs ?? current.timestamp
  const elapsedMs = nowMs - lastUploaded.timestamp
  if (elapsedMs < 2500) {
    return { shouldSend: false, reason: 'min_floor_cooldown' }
  }

  const movedM = haversineMeters(lastUploaded.lat, lastUploaded.lng, current.lat, current.lng)
  const speed = current.speedMps ?? 0

  // Always publish immediately past cooldown if GNSS snapped onto a much tighter fix
  if (movedM >= 25 && current.accuracyM < lastUploaded.accuracyM * 0.7) {
    return { shouldSend: true, reason: 'gnss_precision_snap' }
  }

  if (options?.nearZoneBoundary && elapsedMs >= 3500 && movedM >= 3) {
    return { shouldSend: true, reason: 'zone_edge_precision' }
  }

  if (
    speed >= 0.8 &&
    current.headingDeg !== null &&
    lastUploaded.headingDeg !== null &&
    angularDiffDegrees(current.headingDeg, lastUploaded.headingDeg) >= 28
  ) {
    return { shouldSend: true, reason: 'sharp_turn' }
  }

  if (speed >= 2.2) {
    if (elapsedMs >= 4000 || movedM >= 8) {
      return { shouldSend: true, reason: 'sprint_delta' }
    }
    return { shouldSend: false, reason: 'sprint_wait' }
  }

  if (movedM >= 10 || (movedM >= 4 && elapsedMs >= 6000)) {
    return { shouldSend: true, reason: 'walk_delta' }
  }

  if (elapsedMs >= 14000) {
    return { shouldSend: true, reason: 'stationary_heartbeat' }
  }

  return { shouldSend: false, reason: 'idle_saved' }
}

export function predictPlayerPosition(
  base: {
    lat: number
    lng: number
    speedMps: number | null
    headingDeg: number | null
    positionUpdatedAt: string | null
  },
  alignedNowMs: number,
): { lat: number; lng: number } {
  if (
    base.speedMps === null ||
    !Number.isFinite(base.speedMps) ||
    base.speedMps < 0.7 ||
    base.headingDeg === null ||
    !Number.isFinite(base.headingDeg) ||
    !base.positionUpdatedAt
  ) {
    return { lat: base.lat, lng: base.lng }
  }

  const updatedMs = Date.parse(base.positionUpdatedAt)
  if (!Number.isFinite(updatedMs)) {
    return { lat: base.lat, lng: base.lng }
  }

  const rawDt = Math.max(0, (alignedNowMs - updatedMs) / 1000)
  const effectiveDt = Math.min(MAX_PREDICT_HORIZON_SEC, rawDt)
  if (effectiveDt <= 0.15) {
    return { lat: base.lat, lng: base.lng }
  }

  const dampedFactor = Math.pow(VELOCITY_DECAY_PER_SEC, effectiveDt)
  const projectedMeters = Math.min(28, base.speedMps * effectiveDt * dampedFactor)
  const [lng, lat] = projectPointMeters(base.lat, base.lng, base.headingDeg, projectedMeters)
  return { lat, lng }
}

/**
 * Isolated Hybrid Pipeline State: keeps incoming raw fixes (per source) immutable
 * and separated from Kalman-filtered fixes and optional PDR estimates.
 */
export type LocationPipelineState = {
  kalman: GpsKalmanFilterState | null
  rawLatest: UnifiedLocationSample | null
  rawBySource: Partial<Record<LocationSource, UnifiedLocationSample>>
  selectedRaw: UnifiedLocationSample | null
  filteredFix: GpsFix | null
  divergence: SourceDivergenceReport
  lastFilterReason: string
  mockRejectedCount: number
  lastUpdatedAt: number
}

const NO_DIVERGENCE: SourceDivergenceReport = {
  hasConflict: false,
  maxDistanceMeters: 0,
  conflictingSources: null,
  resolvedBy: 'none',
  message: null,
}

export function createLocationPipelineState(): LocationPipelineState {
  return {
    kalman: null,
    rawLatest: null,
    rawBySource: {},
    selectedRaw: null,
    filteredFix: null,
    divergence: NO_DIVERGENCE,
    lastFilterReason: 'idle',
    mockRejectedCount: 0,
    lastUpdatedAt: 0,
  }
}

export function stepLocationPipeline(
  prev: LocationPipelineState,
  rawFix: GpsFix,
  nowMs = Date.now(),
): { state: LocationPipelineState; emitted: boolean; fix: GpsFix | null; reason: string } {
  const unifiedRaw = toUnifiedLocationSample(rawFix, nowMs)
  const nextBySource: Partial<Record<LocationSource, UnifiedLocationSample>> = {
    ...prev.rawBySource,
    [unifiedRaw.source]: unifiedRaw,
  }

  const candidateList = Object.values(nextBySource).filter(
    (item): item is UnifiedLocationSample => Boolean(item),
  )
  const arbitration = selectBestLocationSource(candidateList, nowMs)
  const mockRejectedCount = prev.mockRejectedCount + (unifiedRaw.isMock ? 1 : 0)

  if (unifiedRaw.isMock) {
    return {
      state: {
        ...prev,
        rawLatest: unifiedRaw,
        rawBySource: nextBySource,
        selectedRaw: arbitration.selected ?? prev.selectedRaw,
        divergence: arbitration.divergence,
        lastFilterReason: 'mock_rejected',
        mockRejectedCount,
        lastUpdatedAt: nowMs,
      },
      emitted: false,
      fix: null,
      reason: 'mock_rejected',
    }
  }

  // Cross-Source Divergence Gate:
  // When live sources disagree by >= 150m (e.g., 600-800m moved router vs GNSS),
  // preserve all raw measurements, flag the conflict, reject unverified jumps,
  // and wait for verified GNSS_GPS (`usedSatellites >= 4`) evidence.
  if (arbitration.divergence.hasConflict) {
    const isVerifiedGnss =
      unifiedRaw.source === 'GNSS_GPS' &&
      unifiedRaw.accuracyMeters <= 28 &&
      (unifiedRaw.satellitesUsed === null || unifiedRaw.satellitesUsed >= 4)

    if (arbitration.divergence.resolvedBy === 'gnss_verified' && !isVerifiedGnss) {
      return {
        state: {
          ...prev,
          rawLatest: unifiedRaw,
          rawBySource: nextBySource,
          selectedRaw: arbitration.selected ?? prev.selectedRaw,
          divergence: arbitration.divergence,
          lastFilterReason: 'divergence_unverified_rejected',
          mockRejectedCount,
          lastUpdatedAt: nowMs,
        },
        emitted: false,
        fix: null,
        reason: 'divergence_unverified_rejected',
      }
    }

    if (arbitration.divergence.resolvedBy === 'awaiting_gnss' && !isVerifiedGnss) {
      const distFromFiltered = prev.filteredFix
        ? haversineMeters(prev.filteredFix.lat, prev.filteredFix.lng, unifiedRaw.latitude, unifiedRaw.longitude)
        : 0
      if (prev.filteredFix && distFromFiltered >= SOURCE_DIVERGENCE_THRESHOLD_M) {
        return {
          state: {
            ...prev,
            rawLatest: unifiedRaw,
            rawBySource: nextBySource,
            selectedRaw: prev.selectedRaw,
            divergence: arbitration.divergence,
            lastFilterReason: 'divergence_awaiting_gnss',
            mockRejectedCount,
            lastUpdatedAt: nowMs,
          },
          emitted: false,
          fix: null,
          reason: 'divergence_awaiting_gnss',
        }
      }
    }
  }

  // Only feed Kalman if this sample wins arbitrage against active fresher/higher sources
  if (arbitration.selected && arbitration.selected.source !== unifiedRaw.source) {
    return {
      state: {
        ...prev,
        rawLatest: unifiedRaw,
        rawBySource: nextBySource,
        selectedRaw: arbitration.selected,
        divergence: arbitration.divergence,
        lastFilterReason: 'superseded_by_higher_source',
        mockRejectedCount,
        lastUpdatedAt: nowMs,
      },
      emitted: false,
      fix: null,
      reason: 'superseded_by_higher_source',
    }
  }

  const kalmanStep = stepGpsKalmanFilter(prev.kalman, rawFix)
  const nextFiltered = kalmanStep.emitted ? kalmanStep.fix : prev.filteredFix ?? kalmanStep.fix

  return {
    state: {
      kalman: kalmanStep.state,
      rawLatest: unifiedRaw,
      rawBySource: nextBySource,
      selectedRaw: arbitration.selected ?? unifiedRaw,
      filteredFix: nextFiltered,
      divergence: arbitration.divergence,
      lastFilterReason: kalmanStep.reason,
      mockRejectedCount,
      lastUpdatedAt: nowMs,
    },
    emitted: kalmanStep.emitted,
    fix: nextFiltered,
    reason: kalmanStep.reason,
  }
}
