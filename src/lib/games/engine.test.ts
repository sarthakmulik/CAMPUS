import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bearingDegrees,
  cooldownSecondsRemaining,
  formatCountdownClock,
  formatSurvivalDuration,
  GAME_MANIFEST,
  haversineMeters,
  HUNTER_ABILITIES,
  isValidRoomCode,
  levelFromXp,
  normalizeRoomCode,
  recommendHunterCount,
  RUNNER_ABILITIES,
  turnDirectionLabel,
  validateRoomConfig,
  xpProgressInLevel,
} from './registry'
import {
  buildZoneOverlayGeoJson,
  circleRingCoords,
  computeTargetVector,
  formatDistanceMeters,
  projectPointMeters,
} from './geo'
import {
  createGpsKalmanFilter,
  deriveMotionFromFixes,
  filterGpsSample,
  predictPlayerPosition,
  shouldPublishGpsFix,
  stepGpsKalmanFilter,
} from './telemetryEngine'
import { applyGpsAnchorToCursor, classifyPlayerEnvironment, stepInertialCursor } from './inertialPdr'

test('XP progression computes deterministic levels without overflow', () => {
  assert.equal(levelFromXp(-50), 1)
  assert.equal(levelFromXp(0), 1)
  assert.equal(levelFromXp(199), 1)
  assert.equal(levelFromXp(200), 2)
  assert.equal(levelFromXp(600), 3) // 200 + 400
  const prog = xpProgressInLevel(350)
  assert.equal(prog.level, 2)
  assert.equal(prog.current, 150)
  assert.equal(prog.needed, 400)
})

test('haversineMeters computes accurate walking-scale distances and rejects NaN', () => {
  const zero = haversineMeters(18.5529, 73.8245, 18.5529, 73.8245)
  assert.ok(zero < 0.01)
  // ~111m north per 0.001 degree latitude
  const north111 = haversineMeters(18.5529, 73.8245, 18.5539, 73.8245)
  assert.ok(north111 > 105 && north111 < 118, `expected ~111m, got ${north111}`)
  assert.equal(haversineMeters(Number.NaN, 73.8, 18.5, 73.8), Number.POSITIVE_INFINITY)
})

test('bearingDegrees & turnDirectionLabel provide accurate relative turn cues', () => {
  const east = bearingDegrees(18.55, 73.82, 18.55, 73.83)
  assert.ok(Math.abs(east - 90) < 1)
  assert.equal(turnDirectionLabel(east, 88), 'Straight ahead')
  assert.equal(turnDirectionLabel(east, 0), 'Turn right')
  assert.equal(turnDirectionLabel(east, 180), 'Turn left')
  assert.equal(turnDirectionLabel(east, 270), 'Turn around')
  assert.equal(turnDirectionLabel(east, null), 'Head East')
})

test('formatSurvivalDuration formats seconds, minutes, and hours cleanly', () => {
  assert.equal(formatSurvivalDuration(42), '42s')
  assert.equal(formatSurvivalDuration(185), '3m')
  assert.equal(formatSurvivalDuration(3720), '1h 2m')
})

test('GAME_MANIFEST exposes live manhunt core cleanly', () => {
  assert.ok(GAME_MANIFEST.manhunt)
  assert.ok(GAME_MANIFEST.manhunt.highlights.length >= 3)
})

test('room code sanitizer, hunter recommendations, and config validation', () => {
  assert.equal(normalizeRoomCode(' ab-9x2q! '), 'AB9X2Q')
  assert.equal(normalizeRoomCode('lowercase1234'), 'LOWERC')
  assert.equal(isValidRoomCode('mh7q4k'), true)
  assert.equal(isValidRoomCode('MH7Q4'), false)

  assert.equal(recommendHunterCount(2), 1)
  assert.equal(recommendHunterCount(4), 1)
  assert.equal(recommendHunterCount(6), 2)
  assert.equal(recommendHunterCount(10), 3)

  assert.equal(
    validateRoomConfig({
      name: 'Quad Squad',
      radiusM: 450,
      maxPlayers: 10,
      durationMin: 20,
      hunterCount: 2,
      headStartSec: 45,
    }),
    null,
  )
  assert.ok(
    validateRoomConfig({
      radiusM: 40,
      maxPlayers: 10,
      durationMin: 20,
      hunterCount: 2,
      headStartSec: 45,
    })?.includes('radius'),
  )
  assert.ok(
    validateRoomConfig({
      radiusM: 450,
      maxPlayers: 4,
      durationMin: 20,
      hunterCount: 4,
      headStartSec: 45,
    })?.includes('Hunters'),
  )
})

test('geo helpers generate closed boundary rings and accurate vectors', () => {
  const [lng, lat] = projectPointMeters(18.5529, 73.8245, 0, 500)
  const dist = haversineMeters(18.5529, 73.8245, lat, lng)
  assert.ok(Math.abs(dist - 500) < 2, `expected ~500m north projection, got ${dist}`)

  const ring = circleRingCoords(18.5529, 73.8245, 450, 32)
  assert.equal(ring.length, 33)
  assert.deepEqual(ring[0], ring[ring.length - 1])

  const geo = buildZoneOverlayGeoJson({
    centerLat: 18.5529,
    centerLng: 73.8245,
    boundaryRadiusM: 500,
    safeRadiusM: 320,
  })
  assert.equal(geo.features.length, 3)

  const vec = computeTargetVector(18.5529, 73.8245, lat, lng)
  assert.ok(Math.abs(vec.bearingDeg) < 1 || Math.abs(vec.bearingDeg - 360) < 1)
  assert.equal(formatDistanceMeters(340.6), '341 m')
  assert.equal(formatDistanceMeters(1450), '1.45 km')
})

test('abilities manifest & cooldown timer helpers behave accurately', () => {
  assert.equal(HUNTER_ABILITIES.length, 4)
  assert.equal(RUNNER_ABILITIES.length, 4)
  const now = 1_700_000_000_000
  const future = new Date(now + 14_200).toISOString()
  assert.equal(cooldownSecondsRemaining(future, now), 15)
  assert.equal(cooldownSecondsRemaining(new Date(now - 1000).toISOString(), now), 0)
  assert.equal(cooldownSecondsRemaining(null, now), 0)
  assert.equal(formatCountdownClock(125), '02:05')
  assert.equal(formatCountdownClock(-4), '00:00')
})

test('Uber-style GPS noise filter, adaptive upload gate, and dead-reckoning predictor', () => {
  const baseTs = 1_700_000_000_000
  const fix0 = {
    lat: 18.5529,
    lng: 73.8245,
    accuracyM: 8,
    headingDeg: null,
    speedMps: null,
    timestamp: baseTs,
  }

  // Rejects bad indoor cell spike when accurate fix was recent
  const noisy = { ...fix0, accuracyM: 140, timestamp: baseTs + 4000 }
  assert.equal(filterGpsSample(fix0, noisy).accepted, false)

  // Rejects impossible >45m/s teleport jump
  const teleport = { ...fix0, lat: 18.6, timestamp: baseTs + 3000 }
  assert.equal(filterGpsSample(fix0, teleport).accepted, false)

  // Derives speed + heading cleanly from genuine walk fix (~22m in 5s = ~4.4 m/s)
  const walkFix = { ...fix0, lat: 18.5531, accuracyM: 7, timestamp: baseTs + 5000 }
  const filteredWalk = filterGpsSample(fix0, walkFix)
  assert.equal(filteredWalk.accepted, true)
  if (filteredWalk.accepted) {
    assert.ok((filteredWalk.fix.speedMps ?? 0) > 3.5)
    assert.ok(filteredWalk.fix.headingDeg !== null)
  }

  // Adaptive upload gate: enforces 2.5s cooldown floor
  assert.equal(
    shouldPublishGpsFix(fix0, { ...walkFix, timestamp: baseTs + 1500 }, { nowMs: baseTs + 1500 }).shouldSend,
    false,
  )

  // Stationary stretches upload heartbeat to 14s
  const still5s = { ...fix0, lat: 18.552905, timestamp: baseTs + 5000 }
  assert.equal(shouldPublishGpsFix(fix0, still5s, { nowMs: baseTs + 5000 }).shouldSend, false)
  assert.equal(
    shouldPublishGpsFix(fix0, { ...still5s, timestamp: baseTs + 14_200 }, { nowMs: baseTs + 14_200 }).shouldSend,
    true,
  )

  // Sharp >= 28 deg cornering triggers immediate upload past 2.5s floor
  const prevMoving = deriveMotionFromFixes(fix0, walkFix)
  const sharpTurn = { ...prevMoving, lng: prevMoving.lng + 0.0001, headingDeg: 90, speedMps: 2.0, timestamp: prevMoving.timestamp + 3000 }
  const turnGate = shouldPublishGpsFix(prevMoving, sharpTurn, { nowMs: sharpTurn.timestamp })
  assert.equal(turnGate.shouldSend, true)
  assert.equal(turnGate.reason, 'sharp_turn')

  // Dead-reckoning moves north for heading=0, speed=4m/s, dt=2s and caps cleanly
  const pred = predictPlayerPosition(
    {
      lat: 18.5529,
      lng: 73.8245,
      speedMps: 4.0,
      headingDeg: 0,
      positionUpdatedAt: new Date(baseTs).toISOString(),
    },
    baseTs + 2000,
  )
  assert.ok(pred.lat > 18.5529)
})

test('2D Kalman + ZUPT locks stationary device against 3-4s GPS drift and tracks true movement', () => {
  const kf = createGpsKalmanFilter()
  const baseTs = 1_700_000_000_000
  const lock = stepGpsKalmanFilter(kf.state, {
    lat: 18.5529,
    lng: 73.8245,
    accuracyM: 9,
    headingDeg: null,
    speedMps: null,
    timestamp: baseTs,
  })
  assert.equal(lock.emitted, true)
  let state = lock.state

  // Simulate 5 stationary GPS multipath jitters (~4.5m away) every 3.5 seconds — must NOT drift marker
  for (let i = 1; i <= 5; i++) {
    const step = stepGpsKalmanFilter(state, {
      lat: 18.5529 + (i % 2 === 0 ? 0.000035 : -0.00003),
      lng: 73.8245 + (i % 2 === 0 ? -0.000025 : 0.00003),
      accuracyM: 10,
      headingDeg: null,
      speedMps: null,
      timestamp: baseTs + i * 3500,
    })
    state = step.state
    assert.equal(step.emitted, false)
    assert.equal(step.fix.lat, 18.5529)
    assert.equal(step.fix.lng, 73.8245)
  }

  // Simulate crisp walking motion (~18m north with 6m accuracy) — must break stationary lock cleanly
  const walk = stepGpsKalmanFilter(state, {
    lat: 18.55307,
    lng: 73.8245,
    accuracyM: 6,
    headingDeg: 0,
    speedMps: 1.6,
    timestamp: baseTs + 22_000,
  })
  assert.equal(walk.emitted, true)
  assert.ok(walk.fix.lat > 18.55295)
  assert.ok(walk.fix.accuracyM < 12)
})

test('Inertial PDR updates heading at 60Hz and caps uncorrected stride projection cleanly', () => {
  const baseTs = 1_700_000_000_000
  let cursor = applyGpsAnchorToCursor(null, {
    lat: 18.5529,
    lng: 73.8245,
    accuracyM: 6,
    headingDeg: null,
    speedMps: 0,
    timestamp: baseTs,
  })

  // Compass rotation updates heading instantaneously even with zero steps
  cursor = stepInertialCursor(cursor, { headingDeg: 90, stepCount: 0, step: false, ts: baseTs + 100 })!
  assert.equal(cursor.headingDeg, 90)
  assert.equal(cursor.lng, 73.8245)

  // Real footstep advances east smoothly (~0.72m)
  cursor = stepInertialCursor(cursor, { headingDeg: 90, stepCount: 1, step: true, ts: baseTs + 500 })!
  assert.ok(cursor.lng > 73.8245)
  assert.equal(cursor.stepsSinceGps, 1)

  // Bounding guard prevents runaway projection past 7 steps without GNSS re-anchor
  for (let i = 2; i <= 12; i++) {
    cursor = stepInertialCursor(cursor, { headingDeg: 90, stepCount: i, step: true, ts: baseTs + i * 400 })!
  }
  assert.equal(cursor.stepsSinceGps, 7)
})

test('Cold-start 500-600m cell-tower fix snaps immediately to hardware GPS lock & classifier detects indoor floor', () => {
  const kf = createGpsKalmanFilter()
  const baseTs = 1_700_000_000_000

  // Step 1: Cold-start cell-tower fix 560m north of true position
  const coarse = stepGpsKalmanFilter(kf.state, {
    lat: 18.5580,
    lng: 73.8245,
    accuracyM: 480,
    provider: 'network',
    headingDeg: null,
    speedMps: null,
    timestamp: baseTs,
  })
  assert.equal(coarse.emitted, true)

  // Step 2: 2 seconds later, true hardware GPS satellite lock arrives 560m south — must SNAP, NEVER reject!
  const realGps = stepGpsKalmanFilter(coarse.state, {
    lat: 18.5529,
    lng: 73.8245,
    accuracyM: 5,
    provider: 'gps',
    usedSatellites: 11,
    headingDeg: 180,
    speedMps: 0.4,
    timestamp: baseTs + 2000,
  })
  assert.equal(realGps.emitted, true)
  assert.equal(realGps.reason, 'gnss_upgrade_snap')
  assert.equal(realGps.fix.lat, 18.5529)

  // Environment classifier distinguishes clear outdoor GNSS vs multi-floor indoor building
  const outdoor = classifyPlayerEnvironment({ accuracyM: 5, provider: 'gps', usedSatellites: 11, avgCn0DbHz: 31 })
  assert.equal(outdoor.mode, 'outdoor_clear')
  assert.equal(outdoor.isPoorSignal, false)

  const indoor = classifyPlayerEnvironment({
    accuracyM: 18,
    provider: 'gps',
    usedSatellites: 3,
    avgCn0DbHz: 15,
    elevationDeltaM: 6.5,
    lightLux: 120,
    inPocket: false,
  })
  assert.equal(indoor.mode, 'indoor_building')
  assert.equal(indoor.floorDelta, 2)
  assert.equal(indoor.isPoorSignal, true)
})
