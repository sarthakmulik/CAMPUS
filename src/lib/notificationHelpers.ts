import type { NotificationFilter, NotificationItem } from './db'
import type { NotificationActor } from './db'

export type NotificationDisplayRow = {
  key: string
  /** ids of every collapsed notification row (group members) */
  ids: string[]
  /** number of unread source items collapsed into this display row */
  unreadCount: number
  /** newest source item drives destination + text */
  head: NotificationItem
  unread: boolean
  createdAt: string
  actors: NotificationActor[]
  extraCount: number
  title: string
  detail: string | null
  thumb: string | null
}

const VIDEO_THUMB_RE = /\.(?:mp4|mov|webm|m4v)(?:$|\?)/i

export function isNotificationImageUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== 'string') return false
  const trimmed = url.trim()
  if (!trimmed || VIDEO_THUMB_RE.test(trimmed)) return false
  return /^https?:\/\//i.test(trimmed) || trimmed.startsWith('/')
}

export function mergeNotificationLists(
  primary: NotificationItem[],
  extra: NotificationItem[],
): NotificationItem[] {
  const byId = new Map<string, NotificationItem>()
  for (const item of [...primary, ...extra]) {
    if (!item || !item.id) continue
    const prev = byId.get(item.id)
    if (!prev) {
      byId.set(item.id, item)
      continue
    }
    const readAt = prev.readAt ?? item.readAt ?? null
    const useNext = item.createdAt > prev.createdAt
    byId.set(item.id, { ...(useNext ? item : prev), readAt })
  }
  return [...byId.values()].sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt.localeCompare(a.createdAt)
    return b.id.localeCompare(a.id)
  })
}

export function decorateNotificationRows(
  items: NotificationItem[],
  groupKeyFn: (item: NotificationItem) => string | null,
  formatRowText: (
    item: NotificationItem,
    actors: NotificationActor[],
    count: number,
    entityTitle: string | null,
  ) => { title: string; detail: string | null },
): NotificationDisplayRow[] {
  const out: NotificationDisplayRow[] = []
  const index = new Map<string, NotificationDisplayRow>()
  for (const rawItem of items) {
    if (!rawItem || !rawItem.id) continue
    const safeMeta = rawItem.metadata && typeof rawItem.metadata === 'object' && !Array.isArray(rawItem.metadata)
      ? rawItem.metadata
      : {}
    const item: NotificationItem = { ...rawItem, metadata: safeMeta }
    const key = groupKeyFn(item)
    if (key && index.has(key)) {
      const row = index.get(key)!
      if (!row.ids.includes(item.id)) {
        row.ids.push(item.id)
        const itemUnread = item.readAt == null
        row.unread = row.unread || itemUnread
        if (itemUnread) row.unreadCount += 1
        if (item.actor?.id && !row.actors.some(a => a.id === item.actor!.id)) {
          row.actors.push(item.actor)
        }
        if (item.createdAt > row.createdAt) { row.createdAt = item.createdAt; row.head = item }
      }
      continue
    }
    const itemUnread = item.readAt == null
    const row: NotificationDisplayRow = {
      key: item.id,
      ids: [item.id],
      unreadCount: itemUnread ? 1 : 0,
      head: item,
      unread: itemUnread,
      createdAt: item.createdAt,
      actors: item.actor ? [item.actor] : [],
      extraCount: 0,
      title: '',
      detail: null,
      thumb: null,
    }
    out.push(row)
    if (key) index.set(key, row)
  }
  return out.map(row => {
    let title = 'New activity'
    let detail: string | null = null
    try {
      const text = formatRowText(row.head, row.actors, row.ids.length, row.head.title ?? null)
      title = text.title || 'New activity'
      detail = text.detail ?? null
    } catch {
      title = row.head.title || 'New activity'
      detail = null
    }
    const extraCount = Math.max(0, row.ids.length - Math.max(row.actors.length, 1))
    const rawThumb = typeof row.head.metadata.thumb === 'string' ? row.head.metadata.thumb : null
    const thumb = isNotificationImageUrl(rawThumb) ? rawThumb : null
    return { ...row, extraCount, title, detail, thumb }
  })
}

export function computeNotificationUnreadChipCount(
  rows: Pick<NotificationDisplayRow, 'unread' | 'unreadCount'>[],
  filter: NotificationFilter,
  serverUnreadCount?: number,
  markedAllLocally = false,
): number {
  const localUnreadRecords = rows.reduce(
    (sum, row) => sum + (row.unread ? (row.unreadCount ?? 1) : 0),
    0,
  )
  if (markedAllLocally) return localUnreadRecords
  if (
    (filter === 'all' || filter === 'unread')
    && typeof serverUnreadCount === 'number'
  ) {
    return Math.max(0, serverUnreadCount)
  }
  return localUnreadRecords
}

/**
 * Only re-sync the shell unread badge from a NotificationCenter page load when
 * the authoritative unread batch fits within one page AND genuinely differs from
 * the parent's already-loaded count. Prevents infinite load -> bellRefetch loops.
 */
export function shouldSyncUnreadCountFromServer(
  filter: NotificationFilter,
  unreadInBatch: number,
  pageSize: number,
  parentUnreadCount?: number,
): boolean {
  if (filter !== 'all' && filter !== 'unread') return false
  if (typeof parentUnreadCount !== 'number') return false
  if (unreadInBatch >= pageSize) return false
  return unreadInBatch !== parentUnreadCount
}

/**
 * Tracks active notification requests to prevent duplicate identical fetches,
 * discard stale out-of-order responses when switching tabs, and cleanly release
 * in-flight locks on error or completion.
 */
export function createNotificationRequestTracker() {
  let latestId = 0
  let inFlightKey: string | null = null

  return {
    begin(requestKey: string, force = false): number | null {
      if (!force && inFlightKey === requestKey) return null
      latestId += 1
      inFlightKey = requestKey
      return latestId
    },
    isCurrent(id: number): boolean {
      return id === latestId
    },
    finish(id: number, requestKey: string): void {
      if (inFlightKey === requestKey && id === latestId) {
        inFlightKey = null
      }
    },
    reset(): void {
      latestId += 1
      inFlightKey = null
    },
  }
}
