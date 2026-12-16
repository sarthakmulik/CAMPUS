import type { SkLaunchIntent } from '../types'
import { isValidSkRoomCode, normalizeSkRoomCode } from '../utils/skDrawProtocol'

const PENDING_LAUNCH_KEY = 'campus:skribbl:pending_launch_v1'
const ONLINE_ROOM_REF_KEY = 'campus:skribbl:online_room_ref_v1'
const LAUNCH_TTL_MS = 1000 * 60 * 60 * 6 // 6 hours
const ROOM_REF_TTL_MS = 1000 * 60 * 60 * 4 // 4 hours
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type StoredSkRoomRef = {
  userId: string
  roomId: string
  code: string
  savedAt: number
}

export function parseSkHashLaunch(hash: string): SkLaunchIntent | null {
  const trimmed = hash.trim()
  if (trimmed.startsWith('#game/sk/')) {
    const code = normalizeSkRoomCode(trimmed.slice('#game/sk/'.length))
    if (!isValidSkRoomCode(code)) return null
    return {
      kind: 'room_code',
      code,
      createdAt: Date.now(),
      attemptId: `sk_code_${code}_${Date.now()}`,
    }
  }
  if (trimmed.startsWith('#game/sk-invite/')) {
    const inviteId = trimmed.slice('#game/sk-invite/'.length).trim()
    if (!UUID_RE.test(inviteId)) return null
    return {
      kind: 'invite',
      inviteId,
      createdAt: Date.now(),
      attemptId: `sk_inv_${inviteId}`,
    }
  }
  return null
}

export function savePendingSkLaunch(intent: SkLaunchIntent): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PENDING_LAUNCH_KEY, JSON.stringify(intent))
  } catch {
    /* ignore storage limits */
  }
}

export function readPendingSkLaunch(now = Date.now()): SkLaunchIntent | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(PENDING_LAUNCH_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as SkLaunchIntent | null
    if (!parsed || typeof parsed.createdAt !== 'number') {
      window.localStorage.removeItem(PENDING_LAUNCH_KEY)
      return null
    }
    if (now - parsed.createdAt > LAUNCH_TTL_MS) {
      window.localStorage.removeItem(PENDING_LAUNCH_KEY)
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function clearPendingSkLaunch(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(PENDING_LAUNCH_KEY)
  } catch {
    /* ignore */
  }
}

export function scrubSkLaunchHash(): void {
  if (typeof window === 'undefined') return
  try {
    const h = window.location.hash || ''
    if (h.startsWith('#game/sk/') || h.startsWith('#game/sk-invite/')) {
      const next = window.location.pathname + window.location.search + '#games'
      window.history.replaceState(window.history.state, document.title, next)
    }
  } catch {
    /* ignore */
  }
}

export function saveOnlineSkRoomRef(ref: Omit<StoredSkRoomRef, 'savedAt'>): void {
  if (typeof window === 'undefined' || !ref.roomId || !ref.userId) return
  try {
    window.localStorage.setItem(
      ONLINE_ROOM_REF_KEY,
      JSON.stringify({ ...ref, savedAt: Date.now() }),
    )
  } catch {
    /* ignore */
  }
}

export function readOnlineSkRoomRef(userId: string, now = Date.now()): StoredSkRoomRef | null {
  if (typeof window === 'undefined' || !userId) return null
  try {
    const raw = window.localStorage.getItem(ONLINE_ROOM_REF_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as StoredSkRoomRef | null
    if (!parsed || parsed.userId !== userId || !parsed.roomId) {
      return null
    }
    if (now - parsed.savedAt > ROOM_REF_TTL_MS) {
      window.localStorage.removeItem(ONLINE_ROOM_REF_KEY)
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function clearOnlineSkRoomRef(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(ONLINE_ROOM_REF_KEY)
  } catch {
    /* ignore */
  }
}
