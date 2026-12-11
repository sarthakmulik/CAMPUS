import type { CampusPost, PollOption, PollState } from '../types'

/** Recently closed polls remain eligible in Home "For You" for up to 48 hours
 *  so students can see outcomes, then retire automatically into Latest / Profile / My College. */
export const EXPIRED_POLL_FEED_GRACE_HOURS = 48
export const EXPIRED_POLL_FEED_GRACE_MS = EXPIRED_POLL_FEED_GRACE_HOURS * 60 * 60 * 1000

export function hasVotedOnPoll(poll: PollState | null | undefined): boolean {
  return Boolean(poll?.options.some(option => option.mine))
}

export function pollExpiredGraceAgeHours(
  poll: PollState | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!poll || poll.isOpen) return null
  if (!poll.closesAt) return null
  const closeMs = new Date(poll.closesAt).getTime()
  if (!Number.isFinite(closeMs)) return null
  return Math.max(0, (nowMs - closeMs) / 3600000)
}

function toFollowSet(following?: Set<string> | string[]): Set<string> | null {
  if (!following) return null
  return following instanceof Set ? following : new Set(following)
}

/**
 * Determines whether a closed poll should retire from algorithmic discovery ("For You").
 * - Active or unhydrated polls stay eligible.
 * - Polls the viewer voted in or from accounts the viewer follows stay visible.
 * - Closed polls with 0 total votes retire immediately; closed polls older than
 *   48 hours retire automatically while staying accessible in Latest, Following,
 *   My College -> Polls, and author Profiles.
 */
export function isPollRetiredFromDiscovery(
  post: CampusPost,
  poll: PollState | null | undefined,
  options?: { following?: Set<string> | string[]; nowMs?: number },
): boolean {
  if (post.kind !== 'poll' || !poll || poll.isOpen) return false
  if (hasVotedOnPoll(poll)) return false

  const followSet = toFollowSet(options?.following)
  if (!post.anonymous && post.handle && followSet?.has(post.handle)) return false

  if (poll.totalVotes <= 0) return true

  const ageHours = pollExpiredGraceAgeHours(poll, options?.nowMs)
  if (ageHours === null) return true
  return ageHours > EXPIRED_POLL_FEED_GRACE_HOURS
}

/** Soft ranking penalty for closed polls still inside the discovery grace window. */
export function closedPollExpiryPenalty(
  post: CampusPost,
  poll: PollState | null | undefined,
  options?: { following?: Set<string> | string[]; nowMs?: number },
): number {
  if (post.kind !== 'poll' || !poll || poll.isOpen) return 0
  if (poll.totalVotes <= 0) return 5.0
  const ageHours = pollExpiredGraceAgeHours(poll, options?.nowMs)
  const decay = ageHours === null ? 2.4 : Math.min(3.8, 1.4 + (ageHours / EXPIRED_POLL_FEED_GRACE_HOURS) * 2.4)
  return hasVotedOnPoll(poll) ? decay * 0.6 : decay
}

export type ClosedPollSummary = {
  totalVotes: number
  optionCount: number
  isZeroVote: boolean
  winners: PollOption[]
  isTie: boolean
  topPct: number
  myPicks: PollOption[]
  pctById: Record<string, number>
}

export function summarizeClosedPoll(poll: PollState): ClosedPollSummary {
  const totalVotes = Math.max(0, poll.totalVotes)
  const pctById: Record<string, number> = {}
  let topVotes = 0
  for (const option of poll.options) {
    pctById[option.id] = totalVotes > 0 ? Math.round((option.votes / totalVotes) * 100) : 0
    if (option.votes > topVotes) topVotes = option.votes
  }
  const winners = totalVotes > 0 && topVotes > 0
    ? poll.options.filter(option => option.votes === topVotes)
    : []
  const topPct = totalVotes > 0 && winners[0] ? pctById[winners[0].id] ?? 0 : 0
  const myPicks = poll.options.filter(option => option.mine)

  return {
    totalVotes,
    optionCount: poll.options.length,
    isZeroVote: totalVotes <= 0,
    winners,
    isTie: winners.length > 1,
    topPct,
    myPicks,
    pctById,
  }
}
