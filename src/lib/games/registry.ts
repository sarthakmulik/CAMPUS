/**
 * Expandable game manifest, progression math, and server-mirrored GPS spatial
 * helpers (exact distances, bearings, and turn-by-turn direction labels).
 */

export type RegisteredGameMeta = {
  key: string
  badge: string
  accent: string
  minAgeRule: string
  highlights: string[]
}

export const GAME_MANIFEST: Record<string, RegisteredGameMeta> = {
  manhunt: {
    key: 'manhunt',
    badge: '3D GPS Survival',
    accent: '#6654f5',
    minAgeRule: 'Pedestrian-safe areas only · no physical contact required',
    highlights: [
      'Real-time 3D map with turn guidance',
      'Hunters vs Runners with head-start & abilities',
      'Shrinking safe zone + live map objectives',
      'Play anywhere or start in preset campus arenas',
    ],
  },
  infection: {
    key: 'infection',
    badge: 'Escalating Survival',
    accent: '#e11d48',
    minAgeRule: 'Built on Manhunt GPS core',
    highlights: ['Captured runners switch to hunters', 'Dynamic bounty escalation'],
  },
  capture_the_signal: {
    key: 'capture_the_signal',
    badge: 'Squad Strategy',
    accent: '#0d9488',
    minAgeRule: 'Team-vs-team objective control',
    highlights: ['Multi-point territory relays', 'Counter-scan & decoy interference'],
  },
  hide_and_seek: {
    key: 'hide_and_seek',
    badge: 'Close-Quarters',
    accent: '#d97706',
    minAgeRule: 'Single campus block radius',
    highlights: ['Timed lockdown window', 'Proximity audio/haptic sweep'],
  },
  truth_or_dare: {
    key: 'truth_or_dare',
    badge: 'Party Spin Arena',
    accent: '#ec4899',
    minAgeRule: '2-12 players · Pass & Play ready now',
    highlights: [
      'Realistic spinning emerald bottle on circular table',
      '5 curated campus decks + Easy / Medium / Hard',
      'Custom questions with Host approval queue',
      'No-repeat player fairness & full round summary',
    ],
  },
  skribbl: {
    key: 'skribbl',
    badge: 'Live Draw & Guess',
    accent: '#6654f5',
    minAgeRule: '2-12 players · PixiJS Canvas · Online & Solo Practice',
    highlights: [
      'Smooth PixiJS 8 vector sketchpad on desktop & mobile',
      'Public matchmaking, 7-char private codes & friend invites',
      'Server-authoritative word secrecy, hints & speed scoring',
      'Shared CAMPUS XP & Leaderboard progression',
    ],
  },
  imposter: {
    key: 'imposter',
    badge: 'Social Deduction',
    accent: '#f43f5e',
    minAgeRule: '4-10 players · Server-Authoritative Roles · Classic & Campus Chaos',
    highlights: [
      'Everyone gets the secret campus word except the hidden Imposter',
      'Synchronized clue turns, live table discussion & secret ballots',
      'Isolated per-player secrets, deterministic ties & last-gasp word guess',
      'Shared CAMPUS XP, achievements & Leaderboard progression',
    ],
  },
}

/** Deterministic XP curve: level 1 starts at 0, scales smoothly by 200 * level. */
export function levelFromXp(xp: number): number {
  const safe = Math.max(0, Math.floor(xp))
  let level = 1
  let threshold = 200
  let remaining = safe
  while (remaining >= threshold) {
    remaining -= threshold
    level += 1
    threshold = 200 * level
  }
  return level
}

export function xpProgressInLevel(xp: number): {
  level: number
  current: number
  needed: number
  ratio: number
} {
  const safe = Math.max(0, Math.floor(xp))
  let level = 1
  let threshold = 200
  let remaining = safe
  while (remaining >= threshold) {
    remaining -= threshold
    level += 1
    threshold = 200 * level
  }
  return {
    level,
    current: remaining,
    needed: threshold,
    ratio: Math.min(1, remaining / Math.max(1, threshold)),
  }
}

export function formatSurvivalDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec))
  if (s < 60) return `${s}s`
  const mins = Math.floor(s / 60)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`
}

const EARTH_RADIUS_M = 6371000
const toRad = (deg: number) => (deg * Math.PI) / 180
const toDeg = (rad: number) => (rad * 180) / Math.PI

/** Great-circle distance in meters between two WGS84 coordinates. */
export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  if (![lat1, lng1, lat2, lng2].every(Number.isFinite)) return Number.POSITIVE_INFINITY
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

/** Forward compass bearing (0..360 deg, clockwise from true north). */
export function bearingDegrees(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const phi1 = toRad(lat1)
  const phi2 = toRad(lat2)
  const dLambda = toRad(lng2 - lng1)
  const y = Math.sin(dLambda) * Math.cos(phi2)
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda)
  return (toDeg(Math.atan2(y, x)) + 360) % 360
}

/** Short turn instruction relative to the player's current heading. */
export function turnDirectionLabel(
  targetBearingDeg: number,
  playerHeadingDeg: number | null | undefined,
): string {
  if (playerHeadingDeg == null || !Number.isFinite(playerHeadingDeg)) {
    const dirs = ['North', 'NE', 'East', 'SE', 'South', 'SW', 'West', 'NW']
    return `Head ${dirs[Math.round((((targetBearingDeg % 360) + 360) % 360) / 45) % 8]}`
  }
  const delta = ((targetBearingDeg - playerHeadingDeg + 540) % 360) - 180
  const abs = Math.abs(delta)
  if (abs <= 22) return 'Straight ahead'
  if (abs >= 145) return 'Turn around'
  if (abs <= 65) return delta > 0 ? 'Bear right' : 'Bear left'
  return delta > 0 ? 'Turn right' : 'Turn left'
}

/** Normalize user-entered room codes (uppercase A-Z0-9, up to 6 chars). */
export function normalizeRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)
}

export function isValidRoomCode(raw: string): boolean {
  return /^[A-Z0-9]{6}$/.test(normalizeRoomCode(raw))
}

/** Balanced hunter count recommendation based on room capacity (min 1, always leaves >=1 runner). */
export function recommendHunterCount(playerCount: number): number {
  const safe = Math.max(2, Math.floor(playerCount))
  if (safe <= 4) return 1
  if (safe <= 7) return 2
  return Math.max(2, Math.min(safe - 1, Math.round(safe * 0.3)))
}

export function validateRoomConfig(input: {
  name?: string
  radiusM: number
  maxPlayers: number
  durationMin: number
  hunterCount: number
  headStartSec: number
}): string | null {
  if (input.name !== undefined && input.name.trim().length > 48) {
    return 'Room name must be 48 characters or fewer.'
  }
  if (!Number.isFinite(input.radiusM) || input.radiusM < 100 || input.radiusM > 10000) {
    return 'Play area radius must be between 100 m and 10 km.'
  }
  if (!Number.isFinite(input.maxPlayers) || input.maxPlayers < 2 || input.maxPlayers > 30) {
    return 'Room capacity must be between 2 and 30 players.'
  }
  if (!Number.isFinite(input.hunterCount) || input.hunterCount < 1 || input.hunterCount >= input.maxPlayers) {
    return 'Hunters must be at least 1 and less than total capacity.'
  }
  if (!Number.isFinite(input.durationMin) || input.durationMin < 5 || input.durationMin > 90) {
    return 'Match duration must be between 5 and 90 minutes.'
  }
  if (!Number.isFinite(input.headStartSec) || input.headStartSec < 0 || input.headStartSec > 300) {
    return 'Runner head start must be between 0 and 300 seconds.'
  }
  return null
}

export type GameAbilitySpec = {
  key:
    | 'radar_pulse'
    | 'footprint_scanner'
    | 'area_scan'
    | 'bounty_target'
    | 'ghost_mode'
    | 'decoy_signal'
    | 'smoke_screen'
    | 'emergency_escape'
  label: string
  shortHint: string
  cooldownSec: number
}

export const HUNTER_ABILITIES: GameAbilitySpec[] = [
  { key: 'radar_pulse', label: 'Radar Pulse', shortHint: 'Reveal nearby runners', cooldownSec: 45 },
  { key: 'footprint_scanner', label: 'Footprints', shortHint: 'Show recent trails', cooldownSec: 40 },
  { key: 'area_scan', label: 'Area Scan', shortHint: 'Locate sector ring', cooldownSec: 50 },
  { key: 'bounty_target', label: 'Bounty', shortHint: 'Mark priority runner', cooldownSec: 75 },
]

export const RUNNER_ABILITIES: GameAbilitySpec[] = [
  { key: 'ghost_mode', label: 'Ghost Mode', shortHint: 'Hide for 20s', cooldownSec: 55 },
  { key: 'decoy_signal', label: 'Decoy', shortHint: 'Drop fake runner ping', cooldownSec: 45 },
  { key: 'smoke_screen', label: 'Smoke Screen', shortHint: 'Scramble hunter radar', cooldownSec: 75 },
  { key: 'emergency_escape', label: 'Escape Boost', shortHint: 'Clear bounty + 12s stealth', cooldownSec: 90 },
]

export function cooldownSecondsRemaining(
  cooldownUntilIso: string | null | undefined,
  nowMs = Date.now(),
): number {
  if (!cooldownUntilIso) return 0
  const ts = Date.parse(cooldownUntilIso)
  if (!Number.isFinite(ts)) return 0
  return Math.max(0, Math.ceil((ts - nowMs) / 1000))
}

export function formatCountdownClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
}
