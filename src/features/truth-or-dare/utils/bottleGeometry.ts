/**
 * Circular seating coordinates and clockwise bottle physics math for 2-12 players.
 * Convention: 0 deg points straight UP (12 o'clock / North), increasing clockwise.
 * This matches CSS `rotate(angleDeg)` for a vertical bottle SVG whose neck points UP.
 */

export type SeatCoordinate = {
  seatIndex: number
  angleDeg: number
  xPct: number
  yPct: number
}

/** Normalize any degree angle into [0, 360). */
export function normalizeAngleDeg(deg: number): number {
  const m = deg % 360
  return m < 0 ? m + 360 : m
}

/** Clockwise seat angle in degrees where seat 0 sits at 12 o'clock (0 deg). */
export function seatAngleDeg(seatIndex: number, playerCount: number): number {
  const safeCount = Math.max(1, Math.floor(playerCount))
  const safeIndex = ((Math.floor(seatIndex) % safeCount) + safeCount) % safeCount
  return (safeIndex / safeCount) * 360
}

/**
 * Compute radial coordinates as container percentages [0..100] so player
 * seats remain circular across mobile portraits and desktop viewports.
 */
export function seatCoordinates(playerCount: number, radiusPct = 38.5): SeatCoordinate[] {
  const safeCount = Math.max(1, Math.floor(playerCount))
  const list: SeatCoordinate[] = []
  for (let i = 0; i < safeCount; i += 1) {
    const angleDeg = seatAngleDeg(i, safeCount)
    const rad = (angleDeg * Math.PI) / 180
    const xPct = Number((50 + radiusPct * Math.sin(rad)).toFixed(3))
    const yPct = Number((50 - radiusPct * Math.cos(rad)).toFixed(3))
    list.push({ seatIndex: i, angleDeg, xPct, yPct })
  }
  return list
}

/**
 * Computes a cumulative clockwise target rotation (strictly greater than currentAngleDeg)
 * so the bottle makes several lively revolutions and eases cleanly onto the chosen seat.
 */
export function computeTargetSpinAngle(
  currentAngleDeg: number,
  targetSeatIndex: number,
  playerCount: number,
  options?: { extraFullSpins?: number; rng?: () => number },
): number {
  const rng = options?.rng ?? Math.random
  const safeCount = Math.max(2, Math.floor(playerCount))
  const extraSpins = options?.extraFullSpins ?? 5 + Math.floor(rng() * 3) // 5..7 spins
  const baseTarget = seatAngleDeg(targetSeatIndex, safeCount)

  // Subtle realistic micro-offset bounded strictly within +/-25% of sector half-width
  // so 12-player seats (30 deg spacing) never appear ambiguous between neighbors.
  const sectorWidth = 360 / safeCount
  const maxJitter = Math.min(7, sectorWidth * 0.22)
  const jitter = (rng() * 2 - 1) * maxJitter

  const currentMod = normalizeAngleDeg(currentAngleDeg)
  const targetMod = normalizeAngleDeg(baseTarget + jitter)
  const forwardDelta = (targetMod - currentMod + 360) % 360
  const adjustedForward = forwardDelta < 15 ? forwardDelta + 360 : forwardDelta

  return Number((currentAngleDeg + extraSpins * 360 + adjustedForward).toFixed(2))
}

/** Standard normalized cubic ease-out for responsive tactile spin deceleration. */
export function easeOutQuart(t: number): number {
  const clamped = Math.max(0, Math.min(1, t))
  return 1 - (1 - clamped) ** 4
}
