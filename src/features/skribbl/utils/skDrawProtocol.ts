import type {
  SkBrushTool,
  SkDifficulty,
  SkDrawBroadcastPacket,
  SkRoomSnapshot,
  SkStroke,
  SkStrokePoint,
} from '../types'

export const SK_LOGICAL_WIDTH = 800
export const SK_LOGICAL_HEIGHT = 600

export const SK_PALETTE = [
  '#111827', // ink black
  '#64748b', // slate gray
  '#ffffff', // pure white
  '#ef4444', // crimson red
  '#f97316', // sunset orange
  '#facc15', // vivid yellow
  '#22c55e', // emerald green
  '#06b6d4', // cyan
  '#3b82f6', // cobalt blue
  '#6654f5', // CAMPUS indigo
  '#ec4899', // berry pink
  '#92400e', // sketch brown
] as const

export const SK_BRUSH_WIDTHS = [4, 9, 16, 26] as const

export const SK_MAX_POINTS_PER_PACKET = 48
export const SK_MAX_STROKE_POINTS = 650
export const SK_MAX_STROKES_PER_TURN = 450
export const SK_MAX_PACKET_BYTES = 8192
export const SK_MAX_DRAW_EVENTS_PER_SEC = 45
export const SK_MIN_BRUSH_WIDTH = 2
export const SK_MAX_BRUSH_WIDTH = 36

const VALID_COLORS = new Set<string>(SK_PALETTE.map(c => c.toLowerCase()))

export function normalizeSkRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 7)
}

export function isValidSkRoomCode(code: string): boolean {
  return /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{7}$/.test(normalizeSkRoomCode(code))
}

export function normalizeGuessText(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
}

export function roundCoord(v: number): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0))
  return Math.round(clamped * 1000) / 1000
}

export function sanitizePressure(p: unknown): number | undefined {
  if (typeof p !== 'number' || !Number.isFinite(p) || p <= 0) return undefined
  return Math.round(Math.min(1.5, Math.max(0.4, p)) * 100) / 100
}

/**
 * Converts client pointer CSS coordinates inside canvas bounds to normalized [0..1]
 * drawing space cleanly without stretching.
 */
export function mapPointerToNormalized(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  pressure?: number,
): SkStrokePoint | null {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null
  }
  const x = roundCoord((clientX - rect.left) / rect.width)
  const y = roundCoord((clientY - rect.top) / rect.height)
  const p = sanitizePressure(pressure)
  return p !== undefined ? { x, y, p } : { x, y }
}

export function normalizedToLogicalPoint(pt: SkStrokePoint): { x: number; y: number } {
  return {
    x: roundCoord(pt.x) * SK_LOGICAL_WIDTH,
    y: roundCoord(pt.y) * SK_LOGICAL_HEIGHT,
  }
}

export function sanitizeStrokeColor(color: unknown, tool: SkBrushTool): string {
  if (tool === 'eraser') return '#ffffff'
  if (typeof color === 'string') {
    const clean = color.trim().toLowerCase()
    if (VALID_COLORS.has(clean)) return clean
  }
  return '#111827'
}

export function clampStrokeWidth(width: unknown): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) return 9
  return Math.round(Math.min(SK_MAX_BRUSH_WIDTH, Math.max(SK_MIN_BRUSH_WIDTH, width)))
}

function isValidPoint(pt: unknown): pt is SkStrokePoint {
  if (!pt || typeof pt !== 'object') return false
  const rec = pt as Record<string, unknown>
  return (
    typeof rec.x === 'number' &&
    typeof rec.y === 'number' &&
    Number.isFinite(rec.x) &&
    Number.isFinite(rec.y) &&
    rec.x >= -0.05 &&
    rec.x <= 1.05 &&
    rec.y >= -0.05 &&
    rec.y <= 1.05
  )
}

function sanitizePoints(points: unknown, maxCount: number): SkStrokePoint[] | null {
  if (!Array.isArray(points) || points.length === 0 || points.length > maxCount) return null
  const out: SkStrokePoint[] = []
  for (const pt of points) {
    if (!isValidPoint(pt)) return null
    const p = sanitizePressure((pt as SkStrokePoint).p)
    out.push(
      p !== undefined
        ? { x: roundCoord(pt.x), y: roundCoord(pt.y), p }
        : { x: roundCoord(pt.x), y: roundCoord(pt.y) },
    )
  }
  return out
}

/**
 * Tracks per-artist sliding-window draw packet rates to protect receivers from
 * forged high-frequency broadcast floods.
 */
export class DrawRateLimiter {
  private readonly timestamps: number[] = []
  constructor(private readonly maxEventsPerSec = SK_MAX_DRAW_EVENTS_PER_SEC) {}

  allow(nowMs = Date.now()): boolean {
    const cutoff = nowMs - 1000
    while (this.timestamps.length > 0 && this.timestamps[0] < cutoff) {
      this.timestamps.shift()
    }
    if (this.timestamps.length >= this.maxEventsPerSec) return false
    this.timestamps.push(nowMs)
    return true
  }

  reset(): void {
    this.timestamps.length = 0
  }
}

export type ValidateDrawContext = {
  expectedArtistId: string | null
  expectedTurnIndex: number
  rateLimiter?: DrawRateLimiter
  nowMs?: number
}

/**
 * Strictly validates an untrusted Supabase Broadcast draw payload before rendering:
 * verifies sender === authoritative artist, active turn match, payload byte budget,
 * bounded point counts, valid coordinates, and rate limits.
 */
export function validateDrawBroadcastPacket(
  raw: unknown,
  ctx: ValidateDrawContext,
): SkDrawBroadcastPacket | null {
  if (!raw || typeof raw !== 'object') return null
  if (!ctx.expectedArtistId) return null

  const obj = raw as Record<string, unknown>
  if (obj.senderId !== ctx.expectedArtistId) return null
  if (typeof obj.turnIndex !== 'number' || obj.turnIndex !== ctx.expectedTurnIndex) return null

  let approxSize = 0
  try {
    approxSize = JSON.stringify(raw).length
  } catch {
    return null
  }
  if (approxSize > SK_MAX_PACKET_BYTES * 4) return null

  if (obj.type === 'canvas_sync') {
    if (!Array.isArray(obj.strokes) || obj.strokes.length > SK_MAX_STROKES_PER_TURN) return null
    const cleanStrokes: SkStroke[] = []
    for (const s of obj.strokes) {
      if (!s || typeof s !== 'object') return null
      const sr = s as Record<string, unknown>
      if (typeof sr.strokeId !== 'string' || sr.strokeId.length === 0 || sr.strokeId.length > 64) {
        return null
      }
      const tool: SkBrushTool = sr.tool === 'eraser' ? 'eraser' : 'pen'
      const points = sanitizePoints(sr.points, SK_MAX_STROKE_POINTS)
      if (!points) return null
      cleanStrokes.push({
        strokeId: sr.strokeId,
        turnIndex: ctx.expectedTurnIndex,
        tool,
        color: sanitizeStrokeColor(sr.color, tool),
        width: clampStrokeWidth(sr.width),
        points,
      })
    }
    return {
      type: 'canvas_sync',
      senderId: ctx.expectedArtistId,
      turnIndex: ctx.expectedTurnIndex,
      strokes: cleanStrokes,
    }
  }

  if (approxSize > SK_MAX_PACKET_BYTES) return null
  if (ctx.rateLimiter && !ctx.rateLimiter.allow(ctx.nowMs)) return null

  const seq = typeof obj.seq === 'number' && Number.isFinite(obj.seq) ? obj.seq : 0

  if (obj.type === 'clear') {
    return {
      type: 'clear',
      senderId: ctx.expectedArtistId,
      turnIndex: ctx.expectedTurnIndex,
      seq,
    }
  }

  if (obj.type === 'undo') {
    const strokeId =
      typeof obj.strokeId === 'string' && obj.strokeId.length > 0 && obj.strokeId.length <= 64
        ? obj.strokeId
        : undefined
    return {
      type: 'undo',
      senderId: ctx.expectedArtistId,
      turnIndex: ctx.expectedTurnIndex,
      seq,
      strokeId,
    }
  }

  if (obj.type === 'stroke_segment') {
    if (typeof obj.strokeId !== 'string' || obj.strokeId.length === 0 || obj.strokeId.length > 64) {
      return null
    }
    const tool: SkBrushTool = obj.tool === 'eraser' ? 'eraser' : 'pen'
    const points = sanitizePoints(obj.points, SK_MAX_POINTS_PER_PACKET)
    if (!points) return null
    return {
      type: 'stroke_segment',
      senderId: ctx.expectedArtistId,
      turnIndex: ctx.expectedTurnIndex,
      seq,
      strokeId: obj.strokeId,
      tool,
      color: sanitizeStrokeColor(obj.color, tool),
      width: clampStrokeWidth(obj.width),
      points,
    }
  }

  return null
}

/** Deterministic monotonic eventSeq guard preventing stale overwrites. */
export function shouldAcceptSkSnapshot(
  currentSeq: number | null,
  next: SkRoomSnapshot,
): boolean {
  if (currentSeq === null) return true
  return next.eventSeq >= currentSeq
}

/** Clock-skew-safe remaining timer calculation mirroring server timestamps. */
export function computeSkClockOffsetMs(serverNowIso: string, localNowMs = Date.now()): number {
  const serverMs = Date.parse(serverNowIso)
  if (!Number.isFinite(serverMs)) return 0
  return serverMs - localNowMs
}

export function computeSkRemainingMs(
  targetIso: string | null,
  clockOffsetMs: number,
  localNowMs = Date.now(),
): number {
  if (!targetIso) return 0
  const targetMs = Date.parse(targetIso)
  if (!Number.isFinite(targetMs)) return 0
  return Math.max(0, targetMs - (localNowMs + clockOffsetMs))
}

/** Solo Practice prompt bank (completely client-isolated, zero server XP interaction). */
export const SK_PRACTICE_WORDS: Array<{ word: string; category: string; difficulty: SkDifficulty }> = [
  { word: 'chai', category: 'campus', difficulty: 'easy' },
  { word: 'backpack', category: 'campus', difficulty: 'easy' },
  { word: 'rocket', category: 'space', difficulty: 'easy' },
  { word: 'samosa', category: 'food', difficulty: 'easy' },
  { word: 'lighthouse', category: 'places', difficulty: 'medium' },
  { word: 'skateboard', category: 'sports', difficulty: 'medium' },
  { word: 'astronaut', category: 'space', difficulty: 'medium' },
  { word: 'headphones', category: 'tech', difficulty: 'medium' },
  { word: 'constellation', category: 'space', difficulty: 'hard' },
  { word: 'hourglass', category: 'objects', difficulty: 'hard' },
  { word: 'chameleon', category: 'animals', difficulty: 'hard' },
  { word: 'kaleidoscope', category: 'objects', difficulty: 'hard' },
]

export function maskPracticeWord(word: string, revealCount: number): string {
  const chars = Array.from(word)
  const revealable = chars
    .map((ch, idx) => (ch !== ' ' ? idx : -1))
    .filter(idx => idx >= 0)
  const revealed = new Set<number>()
  for (let i = 0; i < Math.min(revealCount, revealable.length); i++) {
    const pick = revealable[(i * 3 + 1) % revealable.length]
    revealed.add(pick)
  }
  return chars
    .map((ch, idx) => (ch === ' ' ? '/' : revealed.has(idx) ? ch.toUpperCase() : '_'))
    .join(' ')
}
