import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyLocationQuality,
  fromUnifiedLocationSample,
  isValidWgs84Coordinate,
  STALE_LOCATION_AGE_MS,
  toUnifiedLocationSample,
} from './locationContract'
import { formatHonestAccuracyLabel, selectBestLocationSource } from './qualityEngine'
import { createGpsSubscriptionHub } from './geolocation'
import {
  createGpsKalmanFilter,
  createLocationPipelineState,
  predictPlayerPosition,
  shouldPublishGpsFix,
  stepGpsKalmanFilter,
  stepLocationPipeline,
} from './telemetryEngine'
import { applyGpsAnchorToCursor, stepInertialCursor, toPdrEstimatedFix } from './inertialPdr'
import { buildZoneOverlayGeoJson } from './geo'
import { haversineMeters } from './registry'

const BASE_TS = 1_750_000_000_000
// Real outdoor test coordinates (Pune campus reference area)
const TRUE_LAT = 18.5529
const TRUE_LNG = 73.8245
// ~610m north-east offset (simulating stale Wi-Fi router / cell centroid)
const OFFSET_600M_LAT = 18.5582
const OFFSET_600M_LNG = 73.8261

test('Regression 1: 500-800m coarse initial fix is honestly marked POOR and NEVER tightened artificially', () => {
  const kf = createGpsKalmanFilter()
  const s1 = stepGpsKalmanFilter(kf.state, {
    lat: OFFSET_600M_LAT,
    lng: OFFSET_600M_LNG,
    accuracyM: 600,
    provider: 'network',
    headingDeg: null,
    speedMps: null,
    timestamp: BASE_TS,
  })
  assert.equal(s1.emitted, true)
  assert.equal(s1.fix.quality, 'POOR')
  assert.ok(s1.fix.accuracyM >= 500)

  // Repeated 600m fixes must NOT shrink reported accuracy down to ±5m
  const s2 = stepGpsKalmanFilter(s1.state, {
    lat: OFFSET_600M_LAT + 0.00002,
    lng: OFFSET_600M_LNG,
    accuracyM: 580,
    provider: 'network',
    headingDeg: null,
    speedMps: 0,
    timestamp: BASE_TS + 5_000,
  })
  assert.ok(s2.fix.accuracyM >= 350, `Expected honest coarse radius >= 350m, got ${s2.fix.accuracyM}`)
  assert.equal(s2.fix.quality, 'POOR')

  const label = formatHonestAccuracyLabel(toUnifiedLocationSample(s2.fix, BASE_TS + 5_000))
  assert.match(label, /Coarse Estimate/i)
})

test('Regression 2: Coarse/moved BSSID offset snaps IMMEDIATELY when verified GNSS arrives 600m away', () => {
  const kf = createGpsKalmanFilter()
  const wrongWifi = stepGpsKalmanFilter(kf.state, {
    lat: OFFSET_600M_LAT,
    lng: OFFSET_600M_LNG,
    accuracyM: 18,
    provider: 'fused',
    source: 'FUSED',
    usedSatellites: 0,
    headingDeg: null,
    speedMps: null,
    timestamp: BASE_TS,
  })
  assert.equal(wrongWifi.emitted, true)

  // Verified GNSS_GPS lock 600m away with 9 satellites snaps cleanly without teleport lock
  const gnss = stepGpsKalmanFilter(wrongWifi.state, {
    lat: TRUE_LAT,
    lng: TRUE_LNG,
    accuracyM: 7,
    provider: 'gps',
    source: 'GNSS_GPS',
    usedSatellites: 9,
    avgCn0DbHz: 32,
    headingDeg: 180,
    speedMps: 0.2,
    timestamp: BASE_TS + 2_500,
  })
  assert.equal(gnss.emitted, true)
  assert.equal(gnss.reason, 'gnss_upgrade_snap')
  assert.equal(gnss.fix.lat, TRUE_LAT)
  assert.equal(gnss.fix.quality, 'EXCELLENT')
})

test('Regression 3: Teleport spike blocked on 1st outlier, recovered cleanly on 2nd coherent GNSS fix', () => {
  let state = createGpsKalmanFilter().state
  for (let i = 0; i < 4; i++) {
    state = stepGpsKalmanFilter(state, {
      lat: OFFSET_600M_LAT,
      lng: OFFSET_600M_LNG,
      accuracyM: 12,
      provider: 'gps',
      usedSatellites: 6,
      headingDeg: 0,
      speedMps: 0,
      timestamp: BASE_TS + i * 2_000,
    }).state
  }

  // First sudden 610m jump must be held pending confirmation
  const spike1 = stepGpsKalmanFilter(state, {
    lat: TRUE_LAT,
    lng: TRUE_LNG,
    accuracyM: 8,
    provider: 'gps',
    usedSatellites: 10,
    headingDeg: 0,
    speedMps: 0,
    timestamp: BASE_TS + 8_000,
  })
  assert.equal(spike1.emitted, false)
  assert.equal(spike1.reason, 'teleport_spike')

  // Second consecutive coherent fix within 80m must trigger immediate recovery
  const spike2 = stepGpsKalmanFilter(spike1.state, {
    lat: TRUE_LAT + 0.00003,
    lng: TRUE_LNG - 0.00002,
    accuracyM: 7,
    provider: 'gps',
    usedSatellites: 11,
    headingDeg: 0,
    speedMps: 0.4,
    timestamp: BASE_TS + 9_500,
  })
  assert.equal(spike2.emitted, true)
  assert.equal(spike2.reason, 'teleport_recovered')
  assert.ok(haversineMeters(spike2.fix.lat, spike2.fix.lng, TRUE_LAT, TRUE_LNG) < 10)
})

test('Regression 4: Post-GNSS coarse network bounce is rejected (`inaccurate_spike`)', () => {
  const s1 = stepGpsKalmanFilter(null, {
    lat: TRUE_LAT,
    lng: TRUE_LNG,
    accuracyM: 6,
    provider: 'gps',
    source: 'GNSS_GPS',
    usedSatellites: 11,
    headingDeg: 0,
    speedMps: 0,
    timestamp: BASE_TS,
  })
  const bounce = stepGpsKalmanFilter(s1.state, {
    lat: OFFSET_600M_LAT,
    lng: OFFSET_600M_LNG,
    accuracyM: 420,
    provider: 'network',
    source: 'NETWORK',
    headingDeg: null,
    speedMps: null,
    timestamp: BASE_TS + 3_000,
  })
  assert.equal(bounce.emitted, false)
  assert.equal(bounce.reason, 'inaccurate_spike')
})

test('Regression 5: Mock locations are rejected by quality engine, arbitrage, and Kalman filter', () => {
  const kf = createGpsKalmanFilter()
  const mocked = stepGpsKalmanFilter(kf.state, {
    lat: TRUE_LAT,
    lng: TRUE_LNG,
    accuracyM: 3,
    provider: 'gps',
    source: 'GNSS_GPS',
    usedSatellites: 12,
    isMock: true,
    headingDeg: 0,
    speedMps: 0,
    timestamp: BASE_TS,
  })
  assert.equal(mocked.emitted, false)
  assert.equal(mocked.reason, 'mock_rejected')

  const sample = toUnifiedLocationSample(mocked.fix, BASE_TS)
  assert.equal(sample.quality, 'POOR')
  const arb = selectBestLocationSource([sample], BASE_TS)
  assert.equal(arb.selected, null)
  assert.equal(arb.mockDetected, true)
})

test('Regression 6: Stale fixes (>20s old) fail freshness check and never overwrite fresher locks', () => {
  const staleQuality = classifyLocationQuality({
    latitude: TRUE_LAT,
    longitude: TRUE_LNG,
    accuracyMeters: 6,
    source: 'GNSS_GPS',
    ageMs: STALE_LOCATION_AGE_MS + 5_000,
    satellitesUsed: 9,
  })
  assert.equal(staleQuality, 'STALE')

  const fresh = stepGpsKalmanFilter(null, {
    lat: TRUE_LAT,
    lng: TRUE_LNG,
    accuracyM: 8,
    provider: 'gps',
    headingDeg: null,
    speedMps: null,
    timestamp: BASE_TS + 30_000,
    ageMs: 500,
  })
  const staleOlder = stepGpsKalmanFilter(fresh.state, {
    lat: OFFSET_600M_LAT,
    lng: OFFSET_600M_LNG,
    accuracyM: 5,
    provider: 'gps',
    headingDeg: null,
    speedMps: null,
    timestamp: BASE_TS,
    ageMs: STALE_LOCATION_AGE_MS + 10_000,
  })
  assert.equal(staleOlder.emitted, false)
  assert.equal(staleOlder.reason, 'stale_rejected')
})

test('Regression 7: Android Approximate (`coarseOnly: true`) & Invalid coords handled safely', () => {
  assert.equal(isValidWgs84Coordinate(0, 0), false)
  assert.equal(isValidWgs84Coordinate(91, 73), false)
  assert.equal(isValidWgs84Coordinate(Number.NaN, 73.8), false)

  const approxSample = toUnifiedLocationSample({
    lat: TRUE_LAT,
    lng: TRUE_LNG,
    accuracyM: 1200,
    provider: 'fused',
    coarseOnly: true,
    headingDeg: null,
    speedMps: null,
    timestamp: BASE_TS,
  })
  assert.equal(approxSample.source, 'NETWORK')
  assert.equal(approxSample.quality, 'POOR')
  assert.match(formatHonestAccuracyLabel(approxSample), /Approximate Mode/i)
})

test('Regression 8: Website BROWSER never claims verified GNSS EXCELLENT & discloses missing satellites honestly', () => {
  const desktopWeb = toUnifiedLocationSample({
    lat: OFFSET_600M_LAT,
    lng: OFFSET_600M_LNG,
    accuracyM: 650,
    provider: 'web',
    source: 'BROWSER',
    headingDeg: null,
    speedMps: null,
    timestamp: BASE_TS,
    ageMs: 400,
  })
  assert.equal(desktopWeb.source, 'BROWSER')
  assert.equal(desktopWeb.quality, 'POOR')
  assert.match(formatHonestAccuracyLabel(desktopWeb), /Coarse Estimate/i)

  const mobileWeb = toUnifiedLocationSample({
    lat: TRUE_LAT,
    lng: TRUE_LNG,
    accuracyM: 9,
    provider: 'web',
    source: 'BROWSER',
    headingDeg: 45,
    speedMps: 1.3,
    timestamp: BASE_TS,
    ageMs: 400,
  })
  // Without GNSS satellite verification, BROWSER caps at GOOD (never EXCELLENT) and discloses No GNSS Sats
  assert.equal(mobileWeb.quality, 'GOOD')
  assert.match(formatHonestAccuracyLabel(mobileWeb), /No GNSS Sats/i)
})

test('Regression 9: Isolated PDR (`PDR_ESTIMATED`) never overwrites raw GNSS and degrades honestly with steps', () => {
  const rawGps = {
    lat: TRUE_LAT,
    lng: TRUE_LNG,
    accuracyM: 6,
    provider: 'gps' as const,
    source: 'GNSS_GPS' as const,
    usedSatellites: 10,
    headingDeg: 90,
    speedMps: 1.2,
    timestamp: BASE_TS,
  }
  let cursor = applyGpsAnchorToCursor(null, rawGps)
  for (let i = 1; i <= 5; i++) {
    cursor = stepInertialCursor(cursor, { headingDeg: 90, stepCount: i, step: true, ts: BASE_TS + i * 500 })!
  }
  const pdrFix = toPdrEstimatedFix(cursor, BASE_TS + 3_000)
  assert.equal(pdrFix.source, 'PDR_ESTIMATED')
  assert.equal(pdrFix.isEstimated, true)
  assert.equal(pdrFix.accuracyM, 15) // 6 + 5 * 1.8 = 15
  assert.equal(pdrFix.quality, 'FAIR') // Capped at FAIR, never EXCELLENT/GOOD
  // Base GNSS anchor remained completely immutable
  assert.equal(cursor.baseGps.lat, TRUE_LAT)
  assert.equal(cursor.baseGps.lng, TRUE_LNG)
})

test('Regression 10: Multi-source pipeline arbitrage elects verified GNSS_GPS over concurrent NETWORK/FUSED', () => {
  let pipe = createLocationPipelineState()

  // Cold-start Network sample arrives first
  const r1 = stepLocationPipeline(
    pipe,
    {
      lat: OFFSET_600M_LAT,
      lng: OFFSET_600M_LNG,
      accuracyM: 520,
      provider: 'network',
      source: 'NETWORK',
      headingDeg: null,
      speedMps: null,
      timestamp: BASE_TS,
    },
    BASE_TS,
  )
  pipe = r1.state
  assert.equal(r1.emitted, true)

  // Accurate GNSS arrives 2s later -> selected & snaps cleanly
  const r2 = stepLocationPipeline(
    pipe,
    {
      lat: TRUE_LAT,
      lng: TRUE_LNG,
      accuracyM: 7,
      provider: 'gps',
      source: 'GNSS_GPS',
      usedSatellites: 9,
      headingDeg: 10,
      speedMps: 0.5,
      timestamp: BASE_TS + 2_000,
    },
    BASE_TS + 2_000,
  )
  pipe = r2.state
  assert.equal(r2.emitted, true)
  assert.equal(pipe.selectedRaw?.source, 'GNSS_GPS')
  assert.ok(pipe.rawBySource.NETWORK)
  assert.ok(pipe.rawBySource.GNSS_GPS)

  // Concurrent divergent NETWORK update afterward is rejected cleanly by the Cross-Source Divergence Gate
  const r3 = stepLocationPipeline(
    pipe,
    {
      lat: OFFSET_600M_LAT,
      lng: OFFSET_600M_LNG,
      accuracyM: 480,
      provider: 'network',
      source: 'NETWORK',
      headingDeg: null,
      speedMps: null,
      timestamp: BASE_TS + 3_000,
    },
    BASE_TS + 3_000,
  )
  assert.equal(r3.emitted, false)
  assert.equal(r3.reason, 'divergence_unverified_rejected')
  assert.equal(r3.state.filteredFix?.lat, TRUE_LAT)
})

test('Regression 11: Unified contract round-trip & MapLibre GeoJSON [lng, lat] axis ordering', () => {
  const sample = toUnifiedLocationSample({
    lat: TRUE_LAT,
    lng: TRUE_LNG,
    accuracyM: 8.4,
    provider: 'gps',
    source: 'GNSS_GPS',
    usedSatellites: 11,
    altitudeM: 561.2,
    headingDeg: 132,
    speedMps: 1.5,
    timestamp: BASE_TS,
  })
  const roundTrip = fromUnifiedLocationSample(sample)
  assert.equal(roundTrip.lat, TRUE_LAT)
  assert.equal(roundTrip.lng, TRUE_LNG)
  assert.equal(roundTrip.source, 'GNSS_GPS')

  const geoJson = buildZoneOverlayGeoJson({
    centerLat: TRUE_LAT,
    centerLng: TRUE_LNG,
    boundaryRadiusM: 400,
    safeRadiusM: 250,
  })
  const firstRingPoint = geoJson.features[1].geometry.coordinates[0][0]
  // GeoJSON standard strictly uses [longitude, latitude]
  assert.ok(Math.abs(firstRingPoint[0] - TRUE_LNG) < 0.01)
  assert.ok(Math.abs(firstRingPoint[1] - TRUE_LAT) < 0.01)

  // Publish gate immediately allows 25m+ precision improvement after cooldown
  const gate = shouldPublishGpsFix(
    { lat: OFFSET_600M_LAT, lng: OFFSET_600M_LNG, accuracyM: 550, headingDeg: null, speedMps: 0, timestamp: BASE_TS },
    roundTrip,
    { nowMs: BASE_TS + 3_000 },
  )
  assert.equal(gate.shouldSend, true)
  assert.equal(gate.reason, 'gnss_precision_snap')

  // Multi-device predictor bounds projection smoothly
  const pred = predictPlayerPosition(
    {
      lat: TRUE_LAT,
      lng: TRUE_LNG,
      speedMps: 4,
      headingDeg: 0,
      positionUpdatedAt: new Date(BASE_TS).toISOString(),
    },
    BASE_TS + 10_000,
  )
  assert.ok(haversineMeters(TRUE_LAT, TRUE_LNG, pred.lat, pred.lng) <= 28.5)
})

test('Regression 12: Shared subscription hub preserves live match GPS during Snap to GPS & Diag probes without listener leaks', () => {
  let adapterStarts = 0
  let adapterStops = 0
  let activeEmitRaw: ((raw: Parameters<typeof toUnifiedLocationSample>[0] & { headingDeg: number | null; speedMps: number | null }) => void) | null = null

  const hub = createGpsSubscriptionHub({
    start({ emitRaw }) {
      adapterStarts += 1
      activeEmitRaw = emitRaw
      return () => {
        adapterStops += 1
        activeEmitRaw = null
      }
    },
  })

  const matchFixes: number[] = []
  const stopMatch = hub.subscribe({
    onFix: f => matchFixes.push(f.lat),
  })
  assert.equal(adapterStarts, 1)
  assert.equal(hub.getSubscriberCount(), 1)

  activeEmitRaw!({
    lat: TRUE_LAT,
    lng: TRUE_LNG,
    accuracyM: 8,
    provider: 'gps',
    source: 'GNSS_GPS',
    usedSatellites: 9,
    headingDeg: 0,
    speedMps: 0.5,
    timestamp: BASE_TS,
    ageMs: 100,
  })
  assert.equal(matchFixes.length, 1)

  // Concurrent Snap-to-GPS probe & Diag probe attach and detach cleanly
  const snapFixes: number[] = []
  const stopSnap = hub.subscribe({ onFix: f => snapFixes.push(f.lat) })
  const stopDiag = hub.subscribe({ onFix: () => undefined })
  assert.equal(hub.getSubscriberCount(), 3)
  assert.equal(adapterStarts, 1, 'Adapter must only start once regardless of subscriber count')

  stopSnap()
  stopDiag()
  stopDiag() // idempotent extra teardown must never decrement twice
  assert.equal(adapterStops, 0, 'Tearing down Snap/Diag probes must NEVER stop active live match tracking')
  assert.equal(hub.getSubscriberCount(), 1)

  // Active match still receives GNSS updates smoothly after probes finish
  activeEmitRaw!({
    lat: TRUE_LAT + 0.00025,
    lng: TRUE_LNG,
    accuracyM: 6,
    provider: 'gps',
    source: 'GNSS_GPS',
    usedSatellites: 11,
    headingDeg: 0,
    speedMps: 1.4,
    timestamp: BASE_TS + 2_000,
    ageMs: 100,
  })
  assert.equal(matchFixes.length, 2)

  // Final match exit stops adapter completely (zero listener leak)
  stopMatch()
  assert.equal(hub.getSubscriberCount(), 0)
  assert.equal(adapterStops, 1)
  assert.equal(activeEmitRaw, null)
})

test('Regression 13: FUSED fixes without GNSS satellites cannot claim satellite-verified EXCELLENT quality', () => {
  const fusedSample = toUnifiedLocationSample({
    lat: OFFSET_600M_LAT,
    lng: OFFSET_600M_LNG,
    accuracyM: 9,
    provider: 'fused',
    source: 'FUSED',
    usedSatellites: null,
    headingDeg: null,
    speedMps: null,
    timestamp: BASE_TS,
    ageMs: 200,
  })
  assert.equal(fusedSample.satellitesUsed, null)
  assert.equal(fusedSample.quality, 'GOOD')
  assert.match(formatHonestAccuracyLabel(fusedSample), /Unverified GNSS/i)
})

test('Regression 14: 600-800m unverified source disagreement is preserved, flagged, and rejects unverified upgrade until GNSS confirms', () => {
  let pipe = createLocationPipelineState()

  // Initial unverified FUSED at OFFSET_600M (e.g. moved Wi-Fi AP)
  const s1 = stepLocationPipeline(
    pipe,
    {
      lat: OFFSET_600M_LAT,
      lng: OFFSET_600M_LNG,
      accuracyM: 22,
      provider: 'fused',
      source: 'FUSED',
      usedSatellites: null,
      headingDeg: null,
      speedMps: null,
      timestamp: BASE_TS,
      ageMs: 200,
    },
    BASE_TS,
  )
  pipe = s1.state
  assert.equal(s1.emitted, true)

  // Conflicting NETWORK fix 610m away arrives -> disagreement >= 150m must be flagged & rejected
  const s2 = stepLocationPipeline(
    pipe,
    {
      lat: TRUE_LAT,
      lng: TRUE_LNG,
      accuracyM: 120,
      provider: 'network',
      source: 'NETWORK',
      usedSatellites: null,
      headingDeg: null,
      speedMps: null,
      timestamp: BASE_TS + 1_500,
      ageMs: 200,
    },
    BASE_TS + 1_500,
  )
  pipe = s2.state
  assert.equal(s2.emitted, false)
  assert.equal(s2.reason, 'divergence_awaiting_gnss')
  assert.equal(pipe.divergence.hasConflict, true)
  assert.equal(pipe.divergence.resolvedBy, 'awaiting_gnss')
  assert.ok(pipe.divergence.maxDistanceMeters >= 550)
  // Both raw coordinates remain preserved side-by-side in diagnostics
  assert.equal(pipe.rawBySource.FUSED?.latitude, OFFSET_600M_LAT)
  assert.equal(pipe.rawBySource.NETWORK?.latitude, TRUE_LAT)

  // Now genuine GNSS_GPS arrives -> resolves conflict & snaps cleanly to true location!
  const s3 = stepLocationPipeline(
    pipe,
    {
      lat: TRUE_LAT,
      lng: TRUE_LNG,
      accuracyM: 6,
      provider: 'gps',
      source: 'GNSS_GPS',
      usedSatellites: 10,
      headingDeg: 180,
      speedMps: 0.4,
      timestamp: BASE_TS + 3_000,
      ageMs: 100,
    },
    BASE_TS + 3_000,
  )
  pipe = s3.state
  assert.equal(s3.emitted, true)
  assert.equal(s3.reason, 'gnss_upgrade_snap')
  assert.equal(pipe.divergence.hasConflict, true)
  assert.equal(pipe.divergence.resolvedBy, 'gnss_verified')
  assert.equal(pipe.filteredFix?.lat, TRUE_LAT)

  // Subsequent stale/wrong FUSED fix 610m away must now be blocked cleanly (`divergence_unverified_rejected`)
  const s4 = stepLocationPipeline(
    pipe,
    {
      lat: OFFSET_600M_LAT,
      lng: OFFSET_600M_LNG,
      accuracyM: 11,
      provider: 'fused',
      source: 'FUSED',
      usedSatellites: null,
      headingDeg: null,
      speedMps: null,
      timestamp: BASE_TS + 4_500,
      ageMs: 100,
    },
    BASE_TS + 4_500,
  )
  assert.equal(s4.emitted, false)
  assert.equal(s4.reason, 'divergence_unverified_rejected')
  assert.equal(s4.state.filteredFix?.lat, TRUE_LAT)
})
