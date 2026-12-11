import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  buildHighlightedExcerpt,
  computeContextMenuPosition,
  mergeUnifiedPeopleAndGroups,
} from './chatSearch'
import type { ChatSummary, PersonResult } from './db'

function fakeConv(overrides: Partial<ChatSummary>): ChatSummary {
  return {
    id: 'c1',
    kind: 'dm',
    status: 'accepted',
    iRequested: false,
    title: null,
    peerId: 'u1',
    peerName: 'User One',
    peerUsername: 'userone',
    peerAvatar: null,
    memberCount: 2,
    lastPreview: 'Hey',
    lastSenderId: 'u1',
    lastAt: '2026-12-05T10:00:00Z',
    lastSeen: true,
    unread: 0,
    pinned: false,
    muted: false,
    archived: false,
    clearedAt: null,
    ...overrides,
  }
}

function fakePerson(overrides: Partial<PersonResult>): PersonResult {
  return {
    id: 'u2',
    username: 'test123',
    displayName: 'Test123',
    avatarUrl: null,
    collegeShort: 'COEP',
    collegeId: 'col1',
    isPrivate: false,
    isVerified: false,
    ...overrides,
  }
}

test('Unified search merges People & Groups first, ranks exact username before partials, and avoids duplicate DMs', () => {
  const convs: ChatSummary[] = [
    fakeConv({ id: 'dm_u2', kind: 'dm', peerId: 'u2', peerName: 'Test123', peerUsername: 'test123' }),
    fakeConv({ id: 'grp_1', kind: 'group', peerId: null, peerName: 'Test123 Study Crew', peerUsername: '', memberCount: 6 }),
  ]
  const members: PersonResult[] = [
    fakePerson({ id: 'u9', username: 'alpha_test123_dev', displayName: 'Dev Alpha' }),
    fakePerson({ id: 'u2', username: 'test123', displayName: 'Test123', collegeShort: 'COEP' }),
  ]

  const merged = mergeUnifiedPeopleAndGroups('test123', convs, members)
  assert.equal(merged.length, 3)
  // Exact username/display match u2 comes FIRST and preserves existing DM reference
  assert.equal(merged[0].entityType, 'person')
  if (merged[0].entityType === 'person') {
    assert.equal(merged[0].id, 'u2')
    assert.equal(merged[0].existingConversation?.id, 'dm_u2')
    assert.equal(merged[0].collegeShort, 'COEP')
  }
  // Partial u9 vs group match (group name prefix 'Test123 Study Crew' beats substring username)
  assert.equal(merged[1].entityType, 'group')
  assert.equal(merged[2].entityType, 'person')
})

test('Highlighted excerpt safely highlights special characters and spaces without HTML injection', () => {
  const segs = buildHighlightedExcerpt('We discussed c++ & 50% tomorrow at <script>', 'c++ & 50%', 96)
  const matched = segs.filter(s => s.match).map(s => s.text)
  assert.deepEqual(matched, ['c++ & 50%'])
  assert.equal(segs.map(s => s.text).join(''), 'We discussed c++ & 50% tomorrow at <script>')
})

test('Context menu clamps strictly below search/header on first row and above bottom nav on last row', () => {
  // Row 1 near top below search bar (topSafeBoundary = 190)
  const topRowPos = computeContextMenuPosition({
    anchor: { top: 185, bottom: 255, left: 0, right: 380 },
    menuWidth: 200,
    menuHeight: 220,
    viewportWidth: 390,
    viewportHeight: 844,
    topSafeBoundary: 190,
    bottomSafeBoundary: 90,
  })
  assert.ok(topRowPos.top >= 190, `expected top >= 190, got ${topRowPos.top}`)
  assert.equal(topRowPos.originY, 'top')

  // Last row near bottom above bottom nav
  const bottomRowPos = computeContextMenuPosition({
    anchor: { top: 690, bottom: 758, left: 0, right: 380 },
    menuWidth: 200,
    menuHeight: 220,
    viewportWidth: 390,
    viewportHeight: 844,
    topSafeBoundary: 190,
    bottomSafeBoundary: 90,
  })
  assert.ok(
    bottomRowPos.top + 220 <= 844 - 90,
    `menu overflows bottom safe area: ${bottomRowPos.top + 220} > ${844 - 90}`,
  )
  assert.equal(bottomRowPos.originY, 'bottom')
})

test('0100 migration escapes LIKE wildcards, honors user_blocks, and preserves strict permissions', () => {
  const sql = readFileSync(resolve(process.cwd(), 'supabase/migrations/0100_chats_unified_search.sql'), 'utf8')
  assert.ok(sql.includes("escape '\\'"))
  assert.ok(sql.includes('public.user_blocks'))
  assert.ok(sql.includes('revoke all on function public.search_all_chats(text, integer, integer) from public, anon'))
  assert.ok(sql.includes('grant execute on function public.search_all_chats(text, integer, integer) to authenticated'))
})

test('Message context menu prefers above bubble, falls back below near header, and clears soft keyboard + composer', () => {
  // Normal bubble near middle/bottom of thread: prefers above bubble
  const midPos = computeContextMenuPosition({
    anchor: { top: 410, bottom: 458, left: 160, right: 374 },
    menuWidth: 186,
    menuHeight: 220,
    viewportWidth: 390,
    viewportHeight: 844,
    topSafeBoundary: 64,
    bottomSafeBoundary: 92,
    preferRight: true,
    preferAbove: true,
  })
  assert.equal(midPos.originY, 'bottom')
  assert.ok(midPos.top + 220 <= 410, `expected menu above bubble top 410, got bottom ${midPos.top + 220}`)

  // Top bubble directly under thread header: insufficient space above -> flips below header-safe line
  const topBubblePos = computeContextMenuPosition({
    anchor: { top: 72, bottom: 118, left: 48, right: 240 },
    menuWidth: 186,
    menuHeight: 220,
    viewportWidth: 390,
    viewportHeight: 844,
    topSafeBoundary: 64,
    bottomSafeBoundary: 92,
    preferRight: false,
    preferAbove: true,
  })
  assert.equal(topBubblePos.originY, 'top')
  assert.ok(topBubblePos.top >= 118, `expected menu below bubble bottom 118, got ${topBubblePos.top}`)

  // Keyboard open (visualViewport shrunk to 490px, composer at 420px -> bottomSafeBoundary = 76)
  const kbPos = computeContextMenuPosition({
    anchor: { top: 360, bottom: 406, left: 160, right: 374 },
    menuWidth: 186,
    menuHeight: 220,
    viewportWidth: 390,
    viewportHeight: 490,
    topSafeBoundary: 64,
    bottomSafeBoundary: 76,
    preferRight: true,
    preferAbove: true,
  })
  assert.ok(kbPos.top >= 64, `clamped above header: ${kbPos.top}`)
  assert.ok(kbPos.top + 220 <= 490 - 76, `clamped above composer/keyboard: ${kbPos.top + 220} <= ${490 - 76}`)
})

test('Chats inbox two-stage scroll chrome & mobile Android isolation guards', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')

  const chatsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/Chats.tsx'), 'utf8')
  assert.match(chatsSrc, /onInboxChromeLockChange\?: \(locked: boolean\) => void/)
  assert.match(chatsSrc, /className="chats-sticky-chrome"/)
  assert.match(chatsSrc, /className="chats-global-search-wrap"/)
  assert.match(chatsSrc, /className=\{groupPanel \? 'chats-inbox-body is-group-open' : 'chats-inbox-body'\}/)
  assert.match(chatsSrc, /selectInboxFilter/)
  assert.match(chatsSrc, /mainScroller/)

  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8')
  assert.match(appSrc, /chats-filters-away/)
  assert.match(appSrc, /chats-nav-away/)
  assert.match(appSrc, /filtersHideAfter:\s*14/)
  assert.match(appSrc, /chatsHideAfter:\s*18/)
  assert.match(appSrc, /chatsChromeLocked/)

  const cssSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/styles.ui4.css'), 'utf8')
  assert.match(cssSrc, /\.app-shell:not\(\.nav-hidden\)\s+\.chats-sticky-chrome/)
  assert.match(cssSrc, /\.app-shell\.chats-filters-away:not\(\.nav-hidden\)\s+\.chats-sticky-chrome > \.chats-filters/)
  assert.match(cssSrc, /\.app-shell\.chats-nav-away\s+\.mobile-bottom-nav/)
  assert.match(cssSrc, /\.chats-sticky-chrome,\s*\.chats-global-search-wrap,\s*\.chats-inbox-body\s*\{\s*display:\s*contents/)
})
