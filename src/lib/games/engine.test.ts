import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bearingDegrees,
  formatSurvivalDuration,
  GAME_MANIFEST,
  haversineMeters,
  levelFromXp,
  turnDirectionLabel,
  xpProgressInLevel,
} from './registry'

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
