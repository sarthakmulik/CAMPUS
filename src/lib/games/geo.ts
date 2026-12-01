/**
 * Pure GeoJSON & geodesic spatial helpers for MapLibre 3D overlays and turn
 * vectors in CAMPUS Games.
 */
import { bearingDegrees, haversineMeters } from './registry'

const EARTH_RADIUS_M = 6371000
const toRad = (d: number) => (d * Math.PI) / 180
const toDeg = (r: number) => (r * 180) / Math.PI

/** Project a point from (lat, lng) along bearingDeg for distanceM meters. */
export function projectPointMeters(
  lat: number,
  lng: number,
  bearingDeg: number,
  distanceM: number,
): [number, number] {
  const angDist = distanceM / EARTH_RADIUS_M
  const brng = toRad(bearingDeg)
  const phi1 = toRad(lat)
  const lam1 = toRad(lng)

  const phi2 = Math.asin(
    Math.sin(phi1) * Math.cos(angDist) +
      Math.cos(phi1) * Math.sin(angDist) * Math.cos(brng),
  )
  const lam2 =
    lam1 +
    Math.atan2(
      Math.sin(brng) * Math.sin(angDist) * Math.cos(phi1),
      Math.cos(angDist) - Math.sin(phi1) * Math.sin(phi2),
    )

  return [Number(toDeg(lam2).toFixed(6)), Number(toDeg(phi2).toFixed(6))]
}

/** Build a closed [lng, lat] geodesic ring around center (lat, lng). */
export function circleRingCoords(
  centerLat: number,
  centerLng: number,
  radiusM: number,
  steps = 64,
): [number, number][] {
  const safeRadius = Math.max(10, radiusM)
  const ring: [number, number][] = []
  for (let i = 0; i <= steps; i++) {
    const bearing = (i * 360) / steps
    ring.push(projectPointMeters(centerLat, centerLng, bearing, safeRadius))
  }
  return ring
}

/**
 * GeoJSON FeatureCollection with:
 * - world outer veil inverted around the playable boundary
 * - boundary polygon
 * - shrinking safe zone polygon
 */
export function buildZoneOverlayGeoJson(params: {
  centerLat: number
  centerLng: number
  boundaryRadiusM: number
  safeRadiusM?: number
}) {
  const outerRing = circleRingCoords(
    params.centerLat,
    params.centerLng,
    params.boundaryRadiusM,
  )
  const safeRing =
    params.safeRadiusM && params.safeRadiusM > 0
      ? circleRingCoords(params.centerLat, params.centerLng, params.safeRadiusM)
      : outerRing

  // World box hole-punched with outer boundary so outside play area dims clearly
  const worldVeilRing: [number, number][] = [
    [-179.9, -85],
    [179.9, -85],
    [179.9, 85],
    [-179.9, 85],
    [-179.9, -85],
  ]

  return {
    type: 'FeatureCollection' as const,
    features: [
      {
        type: 'Feature' as const,
        properties: { kind: 'out_of_bounds_veil' },
        geometry: {
          type: 'Polygon' as const,
          coordinates: [worldVeilRing, [...outerRing].reverse()],
        },
      },
      {
        type: 'Feature' as const,
        properties: { kind: 'boundary' },
        geometry: {
          type: 'Polygon' as const,
          coordinates: [outerRing],
        },
      },
      {
        type: 'Feature' as const,
        properties: { kind: 'safe_zone' },
        geometry: {
          type: 'Polygon' as const,
          coordinates: [safeRing],
        },
      },
    ],
  }
}

export function formatDistanceMeters(meters: number): string {
  if (!Number.isFinite(meters)) return '—'
  if (meters < 1000) return `${Math.round(meters)} m`
  return `${(meters / 1000).toFixed(2)} km`
}

export function computeTargetVector(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): { distanceM: number; bearingDeg: number } {
  return {
    distanceM: haversineMeters(fromLat, fromLng, toLat, toLng),
    bearingDeg: bearingDegrees(fromLat, fromLng, toLat, toLng),
  }
}
