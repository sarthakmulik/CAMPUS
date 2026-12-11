import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EXPIRED_POLL_FEED_GRACE_HOURS,
  closedPollExpiryPenalty,
  isPollRetiredFromDiscovery,
  summarizeClosedPoll,
} from './polls'
import { rankForYouFeed } from './algorithm/ranker'
import type { CampusPost, PollState } from '../types'

const BASE_TIME = Date.UTC(2026, 11, 11, 12, 0, 0)

function makePollPost(overrides: Partial<CampusPost> = {}): CampusPost {
  return {
    id: 'poll-1',
    author: 'Student One',
    handle: '@student1',
    initials: 'SO',
    college: 'COEP',
    collegeId: 'c1',
    time: '2h',
    createdAt: new Date(BASE_TIME - 2 * 3600 * 1000).toISOString(),
    body: 'Best late-night coffee spot near campus?',
    likes: 8,
    comments: 2,
    reposts: 0,
    kind: 'poll',
    media: [],
    trending: false,
    anonymous: false,
    ...overrides,
  }
}

function makePollState(overrides: Partial<PollState> = {}): PollState {
  return {
    postId: 'poll-1',
    closesAt: new Date(BASE_TIME - 10 * 3600 * 1000).toISOString(),
    isOpen: false,
    multipleChoice: false,
    totalVotes: 24,
    options: [
      { id: 'o1', position: 1, label: 'Goodluck Cafe', votes: 14, mine: false },
      { id: 'o2', position: 2, label: 'Vaishali', votes: 7, mine: true },
      { id: 'o3', position: 3, label: 'Hostel Canteen', votes: 3, mine: false },
    ],
    ...overrides,
  }
}

test('isPollRetiredFromDiscovery enforces 48h grace window, 0-vote prune, and personal exceptions', () => {
  const post = makePollPost()

  // Unhydrated or open polls stay in discovery
  assert.equal(isPollRetiredFromDiscovery(post, undefined, { nowMs: BASE_TIME }), false)
  assert.equal(
    isPollRetiredFromDiscovery(post, makePollState({ isOpen: true }), { nowMs: BASE_TIME }),
    false,
  )

  // Within 48h grace window with unvoted status -> keeps eligible for verdict visibility
  const recentUnvoted = makePollState({
    closesAt: new Date(BASE_TIME - 12 * 3600 * 1000).toISOString(),
    options: [
      { id: 'o1', position: 1, label: 'A', votes: 10, mine: false },
      { id: 'o2', position: 2, label: 'B', votes: 5, mine: false },
    ],
  })
  assert.equal(isPollRetiredFromDiscovery(post, recentUnvoted, { nowMs: BASE_TIME }), false)

  // Older than 48h and viewer did not vote / does not follow -> retired
  const oldUnvoted = makePollState({
    closesAt: new Date(BASE_TIME - (EXPIRED_POLL_FEED_GRACE_HOURS + 2) * 3600 * 1000).toISOString(),
    options: [
      { id: 'o1', position: 1, label: 'A', votes: 10, mine: false },
      { id: 'o2', position: 2, label: 'B', votes: 5, mine: false },
    ],
  })
  assert.equal(isPollRetiredFromDiscovery(post, oldUnvoted, { nowMs: BASE_TIME }), true)

  // Exception 1: Viewer voted on the poll -> stays visible
  const oldVoted = makePollState({
    closesAt: new Date(BASE_TIME - 72 * 3600 * 1000).toISOString(),
  })
  assert.equal(isPollRetiredFromDiscovery(post, oldVoted, { nowMs: BASE_TIME }), false)

  // Exception 2: Viewer follows the author -> stays visible
  assert.equal(
    isPollRetiredFromDiscovery(post, oldUnvoted, { following: ['@student1'], nowMs: BASE_TIME }),
    false,
  )

  // Exception rule does NOT skip retirement for zero-vote anonymous polls
  const zeroVote = makePollState({
    totalVotes: 0,
    closesAt: new Date(BASE_TIME - 60 * 1000).toISOString(),
    options: [
      { id: 'o1', position: 1, label: 'A', votes: 0, mine: false },
      { id: 'o2', position: 2, label: 'B', votes: 0, mine: false },
    ],
  })
  assert.equal(isPollRetiredFromDiscovery(post, zeroVote, { nowMs: BASE_TIME }), true)
})

test('rankForYouFeed demotes closed polls below otherwise identical open polls', () => {
  const openPost = makePollPost({ id: 'open-1' })
  const closedPost = makePollPost({ id: 'closed-1' })
  const pollStates: Record<string, PollState> = {
    'open-1': makePollState({
      postId: 'open-1',
      isOpen: true,
      closesAt: new Date(BASE_TIME + 24 * 3600 * 1000).toISOString(),
    }),
    'closed-1': makePollState({
      postId: 'closed-1',
      isOpen: false,
      closesAt: new Date(BASE_TIME - 20 * 3600 * 1000).toISOString(),
    }),
  }

  assert.equal(closedPollExpiryPenalty(openPost, pollStates['open-1'], { nowMs: BASE_TIME }), 0)
  assert.ok(closedPollExpiryPenalty(closedPost, pollStates['closed-1'], { nowMs: BASE_TIME }) > 0)

  const ranked = rankForYouFeed([closedPost, openPost], {
    nowMs: BASE_TIME,
    pollStates,
    seedKey: 'test',
  })
  assert.equal(ranked[0].post.id, 'open-1')
})

test('summarizeClosedPoll computes winner, tie, picks, and zero-vote state accurately', () => {
  const single = summarizeClosedPoll(makePollState())
  assert.equal(single.isZeroVote, false)
  assert.equal(single.isTie, false)
  assert.equal(single.winners[0]?.label, 'Goodluck Cafe')
  assert.equal(single.topPct, 58)
  assert.equal(single.myPicks[0]?.label, 'Vaishali')

  const tied = summarizeClosedPoll(makePollState({
    totalVotes: 10,
    options: [
      { id: 'o1', position: 1, label: 'React', votes: 5, mine: true },
      { id: 'o2', position: 2, label: 'Svelte', votes: 5, mine: false },
      { id: 'o3', position: 3, label: 'Solid', votes: 0, mine: false },
    ],
  }))
  assert.equal(tied.isTie, true)
  assert.equal(tied.winners.length, 2)
  assert.equal(tied.topPct, 50)

  const zero = summarizeClosedPoll(makePollState({
    totalVotes: 0,
    options: [
      { id: 'o1', position: 1, label: 'Yes', votes: 0, mine: false },
      { id: 'o2', position: 2, label: 'No', votes: 0, mine: false },
    ],
  }))
  assert.equal(zero.isZeroVote, true)
  assert.equal(zero.winners.length, 0)
})

test('Final Verdict UI + smart poll guards are wired cleanly in PostCard, App, MyCollege, and CSS', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')

  const postCardSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/PostCard.tsx'), 'utf8')
  assert.match(postCardSrc, /summarizeClosedPoll/)
  assert.match(postCardSrc, /className="poll-block poll-block-closed"/)
  assert.match(postCardSrc, /className="poll-verdict-toggle"/)
  assert.match(postCardSrc, /className=\{`poll-option result closed/)
  assert.doesNotMatch(postCardSrc, /be the first to vote once it opens/)
  assert.doesNotMatch(postCardSrc, /This poll is closed — results are final\./)

  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8')
  assert.match(appSrc, /isPollRetiredFromDiscovery/)
  assert.match(appSrc, /pollStates:\s*pollStateMap/)

  const mclSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/MyCollege.tsx'), 'utf8')
  assert.match(mclSrc, /aOpen !== bOpen/)

  const cssSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/styles.ui4.css'), 'utf8')
  assert.match(cssSrc, /\.poll-verdict\b/)
  assert.match(cssSrc, /\.poll-option\.result\.closed/)
})
