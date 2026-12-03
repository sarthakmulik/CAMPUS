/**
 * Unified Location Data Contract for CAMPUS Hybrid Positioning.
 * Normalized schema shared across native Android bridges, web geolocation,
 * filtering/PDR pipelines, map rendering, diagnostics, and Supabase sync.
 */
import type { GpsFix, GpsProviderTag, GpsSourceKind } from './geolocation'

export type LocationSource = GpsSourceKind

export type LocationQuality =
  | 'EXCELLENT'
  | 'GOOD'
  | 'FAIR'
  | 'POOR'
  | 'STALE'
  | 'UNAVAILABLE'

export interface UnifiedLocationSample {
  latitude: number
  longitude: number
  accuracyMeters: number
  altitudeMeters: number | null
  verticalAccuracyMeters: number | null
  speedMetersPerSecond: number | null
  speedAccuracyMetersPerSecond: number | null
  bearingDegrees: number | null
  bearingAccuracyDegrees: number | null
  source: LocationSource
  provider: string
  deviceTimestamp: number
  receivedAt: number
  monotonicTimestamp: number | null
  ageMs: number
  satellitesUsed: number | null
  satellitesVisible: number | null
  averageCn0DbHz: number | null
  hasL5: boolean | null
  isMock: boolean
  isEstimated: boolean
  coarseOnly: boolean
  quality: LocationQuality
}

export const STALE_LOCATION_AGE_MS = 20_000

export function isValidWgs84Coordinate(lat: number, lng: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false
  if (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) return false
  return true
}

export function resolveLocationSource(fix: Pick<GpsFix, 'source' | 'provider' | 'isEstimated' | 'coarseOnly' | 'accuracyM'>): LocationSource {
  if (fix.isEstimated || fix.source === 'PDR_ESTIMATED') return 'PDR_ESTIMATED'
  if (fix.coarseOnly) return 'NETWORK'
  if (fix.source) return fix.source
  if (fix.provider === 'gps') return 'GNSS_GPS'
  if (fix.provider === 'network') return 'NETWORK'
  if (fix.provider === 'web') return 'BROWSER'
  return fix.accuracyM > 120 ? 'NETWORK' : 'FUSED'
}

export function providerTagFromSource(source: LocationSource, fallback?: GpsProviderTag): GpsProviderTag {
  if (source === 'GNSS_GPS') return 'gps'
  if (source === 'NETWORK') return 'network'
  if (source === 'BROWSER') return 'web'
  if (source === 'FUSED') return 'fused'
  return fallback ?? 'fused'
}

export function classifyLocationQuality(params: {
  latitude: number
  longitude: number
  accuracyMeters: number
  source: LocationSource
  ageMs: number
  satellitesUsed?: number | null
  isMock?: boolean
  isEstimated?: boolean
  coarseOnly?: boolean
}): LocationQuality {
  if (!isValidWgs84Coordinate(params.latitude, params.longitude) || !Number.isFinite(params.accuracyMeters)) {
    return 'UNAVAILABLE'
  }
  if (params.coarseOnly) return 'POOR'
  if (params.ageMs > STALE_LOCATION_AGE_MS) return 'STALE'
  if (params.isMock) return 'POOR'

  if (params.isEstimated || params.source === 'PDR_ESTIMATED') {
    return params.accuracyMeters <= 35 ? 'FAIR' : 'POOR'
  }

  // Website browser fixes expose no satellite verification; cap below verified GNSS EXCELLENT
  if (params.source === 'BROWSER') {
    if (params.accuracyMeters > 75) return 'POOR'
    if (params.accuracyMeters <= 20 && params.ageMs <= 10_000) return 'GOOD'
    return 'FAIR'
  }

  if (params.accuracyMeters > 100 || params.source === 'NETWORK') {
    return params.accuracyMeters <= 60 && params.source !== 'NETWORK' ? 'FAIR' : 'POOR'
  }

  const gnssVerified =
    params.source === 'GNSS_GPS' &&
    (params.satellitesUsed === null || params.satellitesUsed === undefined || params.satellitesUsed >= 4)

  if (gnssVerified && params.accuracyMeters <= 12 && params.ageMs <= 8_000) {
    return 'EXCELLENT'
  }
  const satsOk =
    params.satellitesUsed === null ||
    params.satellitesUsed === undefined ||
    params.satellitesUsed >= 4
  if (params.accuracyMeters <= 25 && params.ageMs <= 12_000 && satsOk) {
    return 'GOOD'
  }
  if (params.accuracyMeters <= 100) {
    return 'FAIR'
  }
  return 'POOR'
}

export function toUnifiedLocationSample(fix: GpsFix, nowMs = Date.now()): UnifiedLocationSample {
  const receivedAt = typeof fix.receivedAt === 'number' && Number.isFinite(fix.receivedAt) ? fix.receivedAt : nowMs
  const deviceTimestamp = typeof fix.timestamp === 'number' && Number.isFinite(fix.timestamp) ? fix.timestamp : receivedAt
  const ageMs =
    typeof fix.ageMs === 'number' && Number.isFinite(fix.ageMs)
      ? Math.max(0, fix.ageMs)
      : Math.max(0, nowMs - deviceTimestamp)
  const source = resolveLocationSource(fix)
  const isEstimated = Boolean(fix.isEstimated || source === 'PDR_ESTIMATED')
  const isMock = Boolean(fix.isMock)
  const coarseOnly = Boolean(fix.coarseOnly)

  const quality = classifyLocationQuality({
    latitude: fix.lat,
    longitude: fix.lng,
    accuracyMeters: fix.accuracyM,
    source,
    ageMs,
    satellitesUsed: fix.usedSatellites ?? null,
    isMock,
    isEstimated,
    coarseOnly,
  })

  return {
    latitude: fix.lat,
    longitude: fix.lng,
    accuracyMeters: Math.round(fix.accuracyM * 10) / 10,
    altitudeMeters: fix.altitudeM ?? null,
    verticalAccuracyMeters: fix.verticalAccuracyM ?? null,
    speedMetersPerSecond: fix.speedMps ?? null,
    speedAccuracyMetersPerSecond: fix.speedAccuracyMps ?? null,
    bearingDegrees: fix.headingDeg ?? null,
    bearingAccuracyDegrees: fix.bearingAccuracyDeg ?? null,
    source,
    provider: fix.provider ?? providerTagFromSource(source),
    deviceTimestamp,
    receivedAt,
    monotonicTimestamp: fix.elapsedRealtimeMs ?? null,
    ageMs,
    satellitesUsed: fix.usedSatellites ?? null,
    satellitesVisible: fix.totalSatellites ?? null,
    averageCn0DbHz: fix.avgCn0DbHz ?? null,
    hasL5: fix.hasL5 ?? null,
    isMock,
    isEstimated,
    coarseOnly,
    quality,
  }
}

export function fromUnifiedLocationSample(sample: UnifiedLocationSample): GpsFix {
  return {
    lat: sample.latitude,
    lng: sample.longitude,
    accuracyM: sample.accuracyMeters,
    altitudeM: sample.altitudeMeters,
    verticalAccuracyM: sample.verticalAccuracyMeters,
    speedMps: sample.speedMetersPerSecond,
    speedAccuracyMps: sample.speedAccuracyMetersPerSecond,
    headingDeg: sample.bearingDegrees,
    bearingAccuracyDeg: sample.bearingAccuracyDegrees,
    provider: providerTagFromSource(sample.source),
    source: sample.source,
    quality: sample.quality,
    usedSatellites: sample.satellitesUsed,
    totalSatellites: sample.satellitesVisible,
    avgCn0DbHz: sample.averageCn0DbHz,
    hasL5: sample.hasL5,
    isMock: sample.isMock,
    isEstimated: sample.isEstimated,
    coarseOnly: sample.coarseOnly,
    timestamp: sample.deviceTimestamp,
    elapsedRealtimeMs: sample.monotonicTimestamp,
    ageMs: sample.ageMs,
    receivedAt: sample.receivedAt,
  }
}
