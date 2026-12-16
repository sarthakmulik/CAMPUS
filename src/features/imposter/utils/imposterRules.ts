import type { ImpRole, ImpRoomSnapshot } from '../types'

export const IMP_CATEGORY_LABELS: Record<string, string> = {
  campus_locations: 'Campus Locations',
  college_food: 'College Food',
  subjects: 'Academic Subjects',
  student_activities: 'Student Life',
  events: 'Campus Events',
  objects: 'Everyday Objects',
  technology: 'Tech & Gadgets',
  general_knowledge: 'General Knowledge',
}

export function formatImpCategory(cat: string | null | undefined): string {
  if (!cat) return 'Hidden Category'
  return IMP_CATEGORY_LABELS[cat] ?? cat.replace(/_/g, ' ')
}

export function normalizeImpRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 7)
}

export function isValidImpRoomCode(code: string): boolean {
  return /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{7}$/.test(normalizeImpRoomCode(code))
}

export function normalizeImpText(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/**
 * Computes safe Imposter count matching server authority (`imp_safe_imposter_count`):
 * - 4-6 players: strictly 1 Imposter (prevents immediate parity tie).
 * - 7-10 players: 1 or 2 Imposters (default 2 when setting = 0).
 */
export function safeImposterCount(playerCount: number, setting: number): 1 | 2 {
  if (playerCount <= 6) return 1
  if (setting === 1) return 1
  return 2
}

/** Deterministic tie-safe vote resolver mirroring server `imp_resolve_votes_internal`. */
export function resolveVotesDeterministic(
  votes: Array<{ voterId: string; targetId: string }>,
): {
  outcome: 'eliminated' | 'tie_skip' | 'no_votes'
  eliminatedUserId: string | null
  tally: Array<{ targetId: string; votes: number }>
} {
  if (votes.length === 0) {
    return { outcome: 'no_votes', eliminatedUserId: null, tally: [] }
  }

  const counts = new Map<string, number>()
  const uniqueByVoter = new Map<string, string>()
  for (const v of votes) {
    if (!v.voterId || !v.targetId || v.voterId === v.targetId) continue
    uniqueByVoter.set(v.voterId, v.targetId)
  }

  if (uniqueByVoter.size === 0) {
    return { outcome: 'no_votes', eliminatedUserId: null, tally: [] }
  }

  for (const targetId of uniqueByVoter.values()) {
    counts.set(targetId, (counts.get(targetId) ?? 0) + 1)
  }

  const tally = Array.from(counts.entries())
    .map(([targetId, voteCount]) => ({ targetId, votes: voteCount }))
    .sort((a, b) => b.votes - a.votes || a.targetId.localeCompare(b.targetId))

  const topVotes = tally[0].votes
  const topCandidates = tally.filter(t => t.votes === topVotes)
  if (topCandidates.length > 1) {
    // Documented policy: ties never eliminate anyone at random.
    return { outcome: 'tie_skip', eliminatedUserId: null, tally }
  }

  return {
    outcome: 'eliminated',
    eliminatedUserId: topCandidates[0].targetId,
    tally,
  }
}

/** Evaluates Crew vs Imposter win condition parity mirroring `imp_check_win_condition_internal`. */
export function evaluateImposterWinCondition(
  players: Array<{ role: ImpRole; isAlive: boolean; isConnected: boolean }>,
): 'crew' | 'imposters' | null {
  let aliveImposters = 0
  let aliveCrew = 0
  for (const p of players) {
    if (!p.isAlive || !p.isConnected) continue
    if (p.role === 'imposter') aliveImposters += 1
    else aliveCrew += 1
  }
  if (aliveImposters === 0) return 'crew'
  if (aliveImposters >= aliveCrew) return 'imposters'
  return null
}

export function shouldAcceptImpSnapshot(
  currentSeq: number | null,
  next: ImpRoomSnapshot,
): boolean {
  if (currentSeq === null) return true
  if (next.matchNo !== undefined && next.eventSeq === currentSeq) return true
  return next.eventSeq >= currentSeq
}

export function computeImpClockOffsetMs(serverNowIso: string, localNowMs = Date.now()): number {
  const serverMs = Date.parse(serverNowIso)
  if (!Number.isFinite(serverMs)) return 0
  return serverMs - localNowMs
}

export function computeImpRemainingMs(
  phaseEndsAtIso: string | null,
  clockOffsetMs: number,
  localNowMs = Date.now(),
): number {
  if (!phaseEndsAtIso) return 0
  const targetMs = Date.parse(phaseEndsAtIso)
  if (!Number.isFinite(targetMs)) return 0
  return Math.max(0, targetMs - (localNowMs + clockOffsetMs))
}
