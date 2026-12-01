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
