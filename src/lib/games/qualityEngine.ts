/**
 * Location Quality & Source Selection Engine.
 * Evaluates competing GNSS_GPS, FUSED, NETWORK, BROWSER, and PDR_ESTIMATED candidates
 * using freshness, accuracy, satellite support, mock flags, and inertial honesty.
 */
import {
  classifyLocationQuality,
  isValidWgs84Coordinate,
  STALE_LOCATION_AGE_MS,
  type LocationQuality,
  type LocationSource,
  type UnifiedLocationSample,
} from './locationContract'
import { haversineMeters } from './registry'

export type CandidateRejectionReason =
  | 'invalid_coords'
  | 'mock_location'
  | 'stale_fix'
  | 'coarse_superseded_by_gnss'
  | 'divergent_unverified_rejected'
  | 'estimated_superseded_by_live'
  | 'lower_confidence_source'

export const SOURCE_DIVERGENCE_THRESHOLD_M = 150

export type SourceDivergenceReport = {
  hasConflict: boolean
  maxDistanceMeters: number
  conflictingSources: [LocationSource, LocationSource] | null
  resolvedBy: 'none' | 'gnss_verified' | 'awaiting_gnss' | 'coherent_confirmation'
  message: string | null
}

export type SourceArbitrationResult = {
  selected: UnifiedLocationSample | null
  rejected: Array<{ source: UnifiedLocationSample['source']; reason: CandidateRejectionReason; accuracyMeters: number }>
  mockDetected: boolean
  divergence: SourceDivergenceReport
}

const QUALITY_RANK: Record<LocationQuality, number> = {
  EXCELLENT: 5,
  GOOD: 4,
  FAIR: 3,
  POOR: 2,
  STALE: 1,
  UNAVAILABLE: 0,
}

const SOURCE_BASE_BONUS: Record<UnifiedLocationSample['source'], number> = {
  GNSS_GPS: 40,
  FUSED: 30,
  BROWSER: 24,
  PDR_ESTIMATED: 10,
  NETWORK: 0,
}

export function scoreLocationCandidate(sample: UnifiedLocationSample, nowMs = Date.now()): number {
  const ageMs = Math.max(0, sample.monotonicTimestamp !== null ? sample.ageMs : nowMs - sample.deviceTimestamp)
  const freshQuality = classifyLocationQuality({
    latitude: sample.latitude,
    longitude: sample.longitude,
    accuracyMeters: sample.accuracyMeters,
    source: sample.source,
    ageMs,
    satellitesUsed: sample.satellitesUsed,
    isMock: sample.isMock,
    isEstimated: sample.isEstimated,
    coarseOnly: sample.coarseOnly,
  })
  if (freshQuality === 'UNAVAILABLE' || sample.isMock) return -1

  const qualityScore = QUALITY_RANK[freshQuality] * 100
  const sourceBonus = SOURCE_BASE_BONUS[sample.source] ?? 0
  const accPenalty = Math.min(95, sample.accuracyMeters * 0.65)
  const agePenalty = Math.min(80, ageMs / 500)
  const satBonus =
    sample.satellitesUsed !== null && sample.satellitesUsed >= 4
      ? Math.min(20, sample.satellitesUsed * 1.5)
      : 0

  return qualityScore + sourceBonus + satBonus - accPenalty - agePenalty
}

export function detectSourceDivergence(
  candidates: UnifiedLocationSample[],
  nowMs = Date.now(),
): SourceDivergenceReport {
  const freshLive = candidates.filter(c => {
    const age = Math.max(0, c.monotonicTimestamp !== null ? c.ageMs : nowMs - c.deviceTimestamp)
    return (
      !c.isMock &&
      !c.isEstimated &&
      c.source !== 'PDR_ESTIMATED' &&
      age <= STALE_LOCATION_AGE_MS &&
      isValidWgs84Coordinate(c.latitude, c.longitude)
    )
  })

  let maxDist = 0
  let pair: [LocationSource, LocationSource] | null = null
  for (let i = 0; i < freshLive.length; i++) {
    for (let j = i + 1; j < freshLive.length; j++) {
      const a = freshLive[i]
      const b = freshLive[j]
      if (a.source === b.source) continue
      const d = Math.round(haversineMeters(a.latitude, a.longitude, b.latitude, b.longitude))
      if (d > maxDist) {
        maxDist = d
        pair = [a.source, b.source]
      }
    }
  }

  if (maxDist < SOURCE_DIVERGENCE_THRESHOLD_M || !pair) {
    return {
      hasConflict: false,
      maxDistanceMeters: maxDist,
      conflictingSources: null,
      resolvedBy: 'none',
      message: null,
    }
  }

  const gnss = freshLive.find(
    c => c.source === 'GNSS_GPS' && c.accuracyMeters <= 28 && (c.satellitesUsed === null || c.satellitesUsed >= 4),
  )
  if (gnss) {
    return {
      hasConflict: true,
      maxDistanceMeters: maxDist,
      conflictingSources: pair,
      resolvedBy: 'gnss_verified',
      message: `${pair[0]} & ${pair[1]} disagree by ${maxDist}m — GNSS verified lock active.`,
    }
  }

  return {
    hasConflict: true,
    maxDistanceMeters: maxDist,
    conflictingSources: pair,
    resolvedBy: 'awaiting_gnss',
    message: `${pair[0]} & ${pair[1]} disagree by ${maxDist}m — awaiting GNSS verification.`,
  }
}

export function selectBestLocationSource(
  candidates: UnifiedLocationSample[],
  nowMs = Date.now(),
): SourceArbitrationResult {
  const rejected: SourceArbitrationResult['rejected'] = []
  let mockDetected = false
  const viable: Array<{ sample: UnifiedLocationSample; score: number }> = []
  const divergence = detectSourceDivergence(candidates, nowMs)

  const verifiedGnss = candidates.find(c => {
    const age = Math.max(0, c.monotonicTimestamp !== null ? c.ageMs : nowMs - c.deviceTimestamp)
    return (
      !c.isMock &&
      !c.isEstimated &&
      c.source === 'GNSS_GPS' &&
      age <= 12_000 &&
      c.accuracyMeters <= 28 &&
      (c.satellitesUsed === null || c.satellitesUsed >= 4) &&
      isValidWgs84Coordinate(c.latitude, c.longitude)
    )
  })

  const hasFreshPrecise = Boolean(verifiedGnss) || candidates.some(c => {
    const age = Math.max(0, c.monotonicTimestamp !== null ? c.ageMs : nowMs - c.deviceTimestamp)
    return (
      !c.isMock &&
      !c.isEstimated &&
      (c.source === 'GNSS_GPS' || c.source === 'FUSED' || c.source === 'BROWSER') &&
      age <= 12_000 &&
      c.accuracyMeters <= 35 &&
      isValidWgs84Coordinate(c.latitude, c.longitude)
    )
  })

  for (const cand of candidates) {
    if (!isValidWgs84Coordinate(cand.latitude, cand.longitude)) {
      rejected.push({ source: cand.source, reason: 'invalid_coords', accuracyMeters: cand.accuracyMeters })
      continue
    }
    if (cand.isMock) {
      mockDetected = true
      rejected.push({ source: cand.source, reason: 'mock_location', accuracyMeters: cand.accuracyMeters })
      continue
    }
    const age = Math.max(0, cand.monotonicTimestamp !== null ? cand.ageMs : nowMs - cand.deviceTimestamp)
    if (age > STALE_LOCATION_AGE_MS && candidates.length > 1) {
      rejected.push({ source: cand.source, reason: 'stale_fix', accuracyMeters: cand.accuracyMeters })
      continue
    }
    if (verifiedGnss && cand.source !== 'GNSS_GPS' && !cand.isEstimated) {
      const dist = haversineMeters(verifiedGnss.latitude, verifiedGnss.longitude, cand.latitude, cand.longitude)
      if (dist >= SOURCE_DIVERGENCE_THRESHOLD_M) {
        rejected.push({ source: cand.source, reason: 'divergent_unverified_rejected', accuracyMeters: cand.accuracyMeters })
        continue
      }
    }
    if (hasFreshPrecise && cand.source === 'NETWORK') {
      rejected.push({ source: cand.source, reason: 'coarse_superseded_by_gnss', accuracyMeters: cand.accuracyMeters })
      continue
    }
    if (hasFreshPrecise && (cand.source === 'PDR_ESTIMATED' || cand.isEstimated)) {
      rejected.push({ source: cand.source, reason: 'estimated_superseded_by_live', accuracyMeters: cand.accuracyMeters })
      continue
    }
    const score = scoreLocationCandidate(cand, nowMs)
    if (score < 0) {
      rejected.push({ source: cand.source, reason: 'invalid_coords', accuracyMeters: cand.accuracyMeters })
      continue
    }
    viable.push({ sample: cand, score })
  }

  viable.sort((a, b) => b.score - a.score)
  const selected = viable[0]?.sample ?? null
  for (let i = 1; i < viable.length; i++) {
    rejected.push({
      source: viable[i].sample.source,
      reason: 'lower_confidence_source',
      accuracyMeters: viable[i].sample.accuracyMeters,
    })
  }

  return { selected, rejected, mockDetected, divergence }
}

export function formatHonestAccuracyLabel(sample: Pick<UnifiedLocationSample, 'accuracyMeters' | 'source' | 'quality' | 'satellitesUsed' | 'isEstimated' | 'isMock' | 'coarseOnly'>): string {
  const m = Math.round(sample.accuracyMeters)
  if (sample.isMock) return `±${m}m · Mock Location Rejected`
  if (sample.coarseOnly) return `±${m}m · Approximate Mode (Not Precise)`
  if (sample.quality === 'STALE') return `±${m}m · Stale Cache`
  if (sample.quality === 'UNAVAILABLE') return 'Location Unavailable'
  if (sample.isEstimated || sample.source === 'PDR_ESTIMATED') return `±${m}m · PDR Step Estimate`
  if (sample.source === 'BROWSER') {
    if (sample.accuracyMeters > 75) return `±${m}m · Coarse Estimate (Browser/Wi-Fi)`
    return `±${m}m · Browser Location (No GNSS Sats)`
  }
  if (sample.source === 'NETWORK' || sample.accuracyMeters > 100) {
    return `±${m}m · Coarse Estimate (Network)`
  }
  if (sample.source === 'GNSS_GPS' && sample.satellitesUsed !== null) {
    return `±${m}m · GNSS (${sample.satellitesUsed} sats)`
  }
  if (sample.source === 'FUSED') {
    return `±${m}m · Play Fused (Unverified GNSS)`
  }
  return `±${m}m · GPS`
}
