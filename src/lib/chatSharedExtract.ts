import type { ChatAttachment, ChatMessage } from './db'
import { safeHttpUrl } from './safeUrl'

export type SharedMediaItem = {
  id: string
  message: ChatMessage
  attachment: ChatAttachment
  kind: 'image' | 'video'
}

export type SharedLinkItem = {
  id: string
  message: ChatMessage
  url: string
  host: string
  createdAt: string
}

export type SharedFileItem = {
  id: string
  message: ChatMessage
  attachment: ChatAttachment
  isVoice: boolean
}

export type SegregatedChatContent = {
  media: SharedMediaItem[]
  reels: ChatMessage[]
  shared: ChatMessage[]
  links: SharedLinkItem[]
  files: SharedFileItem[]
}

export type SharedSenderFilter = 'all' | 'peer' | 'mine'

const URL_CANDIDATE_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi

function extractSafeLinksFromText(text: string): string[] {
  if (!text) return []
  const matches = text.match(URL_CANDIDATE_RE)
  if (!matches) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawMatch of matches) {
    const cleaned = rawMatch.replace(/[.,!?;:)\]]+$/, '')
    const candidate = cleaned.startsWith('www.') ? `https://${cleaned}` : cleaned
    const safe = safeHttpUrl(candidate)
    if (safe && !seen.has(safe)) {
      seen.add(safe)
      out.push(safe)
    }
  }
  return out
}

/**
 * Segregates conversation messages into Instagram-style shared buckets
 * (`media`, `reels`, `shared`, `links`, `files`), ordered newest first,
 * skipping deleted/system rows and excluding private view-once media.
 */
export function extractChatSharedContent(
  messages: readonly ChatMessage[],
  myUserId: string,
  senderFilter: SharedSenderFilter = 'all',
): SegregatedChatContent {
  const media: SharedMediaItem[] = []
  const reels: ChatMessage[] = []
  const shared: ChatMessage[] = []
  const links: SharedLinkItem[] = []
  const files: SharedFileItem[] = []

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || m.deletedAt || m.isSystem) continue
    const isMine = Boolean(myUserId && m.senderId === myUserId)
    if (senderFilter === 'mine' && !isMine) continue
    if (senderFilter === 'peer' && isMine) continue

    for (let idx = 0; idx < m.attachments.length; idx += 1) {
      const att = m.attachments[idx]
      if (!att || att.viewOnce || att.view_once) continue
      const mime = (att.mime ?? '').toLowerCase()
      const key = `${m.id}:${att.path}:${idx}`
      if (mime.startsWith('image/')) {
        media.push({ id: key, message: m, attachment: att, kind: 'image' })
      } else if (mime.startsWith('video/')) {
        media.push({ id: key, message: m, attachment: att, kind: 'video' })
      } else {
        files.push({ id: key, message: m, attachment: att, isVoice: mime.startsWith('audio/') })
      }
    }

    if (m.sharedKind === 'reel') {
      reels.push(m)
    } else if (m.sharedKind) {
      shared.push(m)
    }

    const foundUrls = extractSafeLinksFromText(m.body ?? '')
    for (let li = 0; li < foundUrls.length; li += 1) {
      const url = foundUrls[li]
      let host = url
      try {
        host = new URL(url).hostname.replace(/^www\./, '')
      } catch {
        /* fallback to url */
      }
      links.push({
        id: `${m.id}:link:${li}`,
        message: m,
        url,
        host,
        createdAt: m.createdAt,
      })
    }
  }

  return { media, reels, shared, links, files }
}
