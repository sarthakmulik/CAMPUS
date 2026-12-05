import type { ChatSummary, PersonResult } from './db'

export type UnifiedSearchEntity =
  | {
      entityType: 'person'
      id: string
      displayName: string
      username: string | null
      avatarUrl: string | null
      collegeShort: string | null
      isVerified: boolean
      existingConversation: ChatSummary | null
      score: number
    }
  | {
      entityType: 'group'
      id: string
      displayName: string
      memberCount: number
      existingConversation: ChatSummary
      score: number
    }

export type HighlightSegment = {
  text: string
  match: boolean
}

export type RectBox = {
  top: number
  bottom: number
  left: number
  right: number
}

/**
 * Computes normalized query relevance score:
 * 0 = exact username, 1 = exact display name, 2 = username prefix,
 * 3 = display name prefix, 4 = partial username/name, 5 = group/other.
 */
export function scorePersonOrChatMatch(
  rawQuery: string,
  username: string | null | undefined,
  displayName: string | null | undefined,
  isGroup = false,
): number {
  const q = rawQuery.trim().replace(/^@+/, '').toLowerCase()
  if (!q) return 10
  const u = (username ?? '').trim().toLowerCase()
  const d = (displayName ?? '').trim().toLowerCase()

  if (!isGroup) {
    if (u && u === q) return 0
    if (d && d === q) return 1
    if (u && u.startsWith(q)) return 2
    if (d && d.startsWith(q)) return 3
    if ((u && u.includes(q)) || (d && d.includes(q))) return 4
    return 5
  }

  // Group relevance (ranked cleanly beneath exact person hits, or inline if strong group match)
  if (d && d === q) return 1.5
  if (d && d.startsWith(q)) return 3.5
  if (d && d.includes(q)) return 4.5
  return 6
}

/**
 * Merges server `searchMembers` hits with matching local DM/Group conversations,
 * strictly ordered Priority-1 People & Groups without duplicate DM entries.
 */
export function mergeUnifiedPeopleAndGroups(
  rawQuery: string,
  conversations: ChatSummary[],
  members: PersonResult[],
): UnifiedSearchEntity[] {
  const q = rawQuery.trim().replace(/^@+/, '').toLowerCase()
  if (!q) return []

  const dmByPeer = new Map<string, ChatSummary>()
  for (const c of conversations) {
    if (c.kind === 'dm' && c.peerId && !dmByPeer.has(c.peerId)) {
      dmByPeer.set(c.peerId, c)
    }
  }

  const byPersonId = new Map<string, UnifiedSearchEntity & { entityType: 'person' }>()

  for (const m of members) {
    const score = scorePersonOrChatMatch(q, m.username, m.displayName, false)
    byPersonId.set(m.id, {
      entityType: 'person',
      id: m.id,
      displayName: m.displayName,
      username: m.username,
      avatarUrl: m.avatarUrl,
      collegeShort: m.collegeShort,
      isVerified: m.isVerified,
      existingConversation: dmByPeer.get(m.id) ?? null,
      score,
    })
  }

  const groups: Array<UnifiedSearchEntity & { entityType: 'group' }> = []

  for (const c of conversations) {
    if (c.kind === 'dm' && c.peerId) {
      const nameHit = c.peerName.toLowerCase().includes(q)
      const userHit = (c.peerUsername ?? '').toLowerCase().includes(q)
      if (!nameHit && !userHit) continue
      if (!byPersonId.has(c.peerId)) {
        byPersonId.set(c.peerId, {
          entityType: 'person',
          id: c.peerId,
          displayName: c.peerName,
          username: c.peerUsername || null,
          avatarUrl: c.peerAvatar,
          collegeShort: null,
          isVerified: false,
          existingConversation: c,
          score: scorePersonOrChatMatch(q, c.peerUsername, c.peerName, false),
        })
      }
    } else if (c.kind === 'group') {
      if (!c.peerName.toLowerCase().includes(q)) continue
      groups.push({
        entityType: 'group',
        id: c.id,
        displayName: c.peerName,
        memberCount: c.memberCount,
        existingConversation: c,
        score: scorePersonOrChatMatch(q, null, c.peerName, true),
      })
    }
  }

  const combined: UnifiedSearchEntity[] = [...byPersonId.values(), ...groups]
  combined.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score
    return a.displayName.localeCompare(b.displayName)
  })
  return combined
}

/**
 * Produces centered excerpt + XSS-safe case-insensitive highlight segments
 * supporting spaces and regex metacharacters cleanly.
 */
export function buildHighlightedExcerpt(
  text: string,
  rawQuery: string,
  maxLength = 96,
): HighlightSegment[] {
  const clean = text ?? ''
  const needle = rawQuery.trim()
  if (!clean) return []
  if (!needle) {
    return [{ text: clean.length > maxLength ? `${clean.slice(0, maxLength - 1)}…` : clean, match: false }]
  }

  const lowerText = clean.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const firstIdx = lowerText.indexOf(lowerNeedle)

  let snippet = clean
  if (clean.length > maxLength) {
    if (firstIdx >= 0 && firstIdx > 32) {
      const start = Math.max(0, firstIdx - 24)
      const end = Math.min(clean.length, start + maxLength - 2)
      snippet = `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`
    } else {
      snippet = `${clean.slice(0, maxLength - 1)}…`
    }
  }

  const segments: HighlightSegment[] = []
  const lowerSnippet = snippet.toLowerCase()
  let cursor = 0
  while (cursor < snippet.length) {
    const idx = lowerSnippet.indexOf(lowerNeedle, cursor)
    if (idx === -1) {
      segments.push({ text: snippet.slice(cursor), match: false })
      break
    }
    if (idx > cursor) {
      segments.push({ text: snippet.slice(cursor, idx), match: false })
    }
    segments.push({ text: snippet.slice(idx, idx + needle.length), match: true })
    cursor = idx + needle.length
  }
  return segments
}

/**
 * Computes fixed viewport coordinates for the conversation contextual menu so it
 * never renders behind headers, search inputs, filter bars, bottom nav, or off-screen.
 */
export function computeContextMenuPosition(params: {
  anchor: RectBox
  menuWidth: number
  menuHeight: number
  viewportWidth: number
  viewportHeight: number
  topSafeBoundary: number
  bottomSafeBoundary: number
  preferRight?: boolean
  preferAbove?: boolean
}): { left: number; top: number; originY: 'top' | 'bottom' } {
  const {
    anchor,
    menuWidth,
    menuHeight,
    viewportWidth,
    viewportHeight,
    topSafeBoundary,
    bottomSafeBoundary,
    preferRight = true,
    preferAbove = false,
  } = params

  const minTop = Math.max(8, topSafeBoundary)
  const maxBottom = Math.max(minTop + 80, viewportHeight - bottomSafeBoundary)
  const maxTopAllowed = Math.max(minTop, maxBottom - menuHeight)

  const spaceBelow = maxBottom - anchor.bottom - 6
  const spaceAbove = anchor.top - minTop - 6

  let top: number
  let originY: 'top' | 'bottom' = 'top'

  if (preferAbove) {
    if (spaceAbove >= menuHeight || spaceAbove >= spaceBelow) {
      top = Math.min(Math.max(anchor.top - menuHeight - 6, minTop), maxTopAllowed)
      originY = 'bottom'
    } else {
      top = Math.min(Math.max(anchor.bottom + 6, minTop), maxTopAllowed)
      originY = 'top'
    }
  } else if (spaceBelow >= menuHeight || spaceBelow >= spaceAbove) {
    top = Math.min(Math.max(anchor.bottom + 6, minTop), maxTopAllowed)
    originY = 'top'
  } else {
    top = Math.min(Math.max(anchor.top - menuHeight - 6, minTop), maxTopAllowed)
    originY = 'bottom'
  }

  const desiredLeft = preferRight
    ? anchor.right - menuWidth - 4
    : anchor.left + 4
  const maxLeft = Math.max(8, viewportWidth - menuWidth - 8)
  const left = Math.min(Math.max(8, desiredLeft), maxLeft)

  return {
    left: Math.round(left),
    top: Math.round(top),
    originY,
  }
}
