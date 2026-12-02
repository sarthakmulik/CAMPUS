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
  type UnifiedLocationSample,
} from './locationContract'

export type CandidateRejectionReason =
  | 'invalid_coords'
  | 'mock_location'
  | 'stale_fix'
  | 'coarse_superseded_by_gnss'
  | 'estimated_superseded_by_live'
  | 'lower_confidence_source'

export type SourceArbitrationResult = {
  selected: UnifiedLocationSample | null
  rejected: Array<{ source: UnifiedLocationSample['source']; reason: CandidateRejectionReason; accuracyMeters: number }>
  mockDetected: boolean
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

export function selectBestLocationSource(
  candidates: UnifiedLocationSample[],
  nowMs = Date.now(),
): SourceArbitrationResult {
  const rejected: SourceArbitrationResult['rejected'] = []
  let mockDetected = false
  const viable: Array<{ sample: UnifiedLocationSample; score: number }> = []

  const hasFreshPrecise = candidates.some(c => {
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

  return { selected, rejected, mockDetected }
}

export function formatHonestAccuracyLabel(sample: Pick<UnifiedLocationSample, 'accuracyMeters' | 'source' | 'quality' | 'satellitesUsed' | 'isEstimated' | 'isMock' | 'coarseOnly'>): string {
  const m = Math.round(sample.accuracyMeters)
  if (sample.isMock) return `±${m}m · Mock Location Rejected`
  if (sample.coarseOnly) return `±${m}m · Approximate Mode (Not Precise)`
  if (sample.quality === 'STALE') return `±${m}m · Stale Cache`
  if (sample.quality === 'UNAVAILABLE') return 'Location Unavailable'
  if (sample.isEstimated || sample.source === 'PDR_ESTIMATED') return `±${m}m · PDR Step Estimate`
  if (sample.source === 'NETWORK' || sample.accuracyMeters > 100) {
    return `±${m}m · Coarse Estimate (${sample.source === 'BROWSER' ? 'Browser/Wi-Fi' : 'Network'})`
  }
  if (sample.source === 'GNSS_GPS' && sample.satellitesUsed !== null) {
    return `±${m}m · GNSS (${sample.satellitesUsed} sats)`
  }
  if (sample.source === 'FUSED') {
    return `±${m}m · Play Fused`
  }
  return `±${m}m · Browser GPS`
}
