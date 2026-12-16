import type { ImpLaunchIntent } from '../types'
import { isValidImpRoomCode, normalizeImpRoomCode } from '../utils/imposterRules'

const PENDING_LAUNCH_KEY = 'campus:imposter:pending_launch_v1'
const ONLINE_ROOM_REF_KEY = 'campus:imposter:online_room_ref_v1'
const LAUNCH_TTL_MS = 1000 * 60 * 60 * 6
const ROOM_REF_TTL_MS = 1000 * 60 * 60 * 4
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type StoredImpRoomRef = {
  userId: string
  roomId: string
  code: string
  savedAt: number
}

export function parseImpHashLaunch(hash: string): ImpLaunchIntent | null {
  const trimmed = hash.trim()
  if (trimmed.startsWith('#game/imp/')) {
    const code = normalizeImpRoomCode(trimmed.slice('#game/imp/'.length))
    if (!isValidImpRoomCode(code)) return null
    return {
      kind: 'room_code',
      code,
      createdAt: Date.now(),
      attemptId: `imp_code_${code}_${Date.now()}`,
    }
  }
  if (trimmed.startsWith('#game/imp-invite/')) {
    const inviteId = trimmed.slice('#game/imp-invite/'.length).trim()
    if (!UUID_RE.test(inviteId)) return null
    return {
      kind: 'invite',
      inviteId,
      createdAt: Date.now(),
      attemptId: `imp_inv_${inviteId}`,
    }
  }
  return null
}

export function savePendingImpLaunch(intent: ImpLaunchIntent): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PENDING_LAUNCH_KEY, JSON.stringify(intent))
  } catch {
    /* ignore */
  }
}

export function readPendingImpLaunch(now = Date.now()): ImpLaunchIntent | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(PENDING_LAUNCH_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as ImpLaunchIntent | null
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

export function clearPendingImpLaunch(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(PENDING_LAUNCH_KEY)
  } catch {
    /* ignore */
  }
}

export function scrubImpLaunchHash(): void {
  if (typeof window === 'undefined') return
  try {
    const h = window.location.hash || ''
    if (h.startsWith('#game/imp/') || h.startsWith('#game/imp-invite/')) {
      const next = window.location.pathname + window.location.search + '#games'
      window.history.replaceState(window.history.state, document.title, next)
    }
  } catch {
    /* ignore */
  }
}

export function saveOnlineImpRoomRef(ref: Omit<StoredImpRoomRef, 'savedAt'>): void {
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

export function readOnlineImpRoomRef(userId: string, now = Date.now()): StoredImpRoomRef | null {
  if (typeof window === 'undefined' || !userId) return null
  try {
    const raw = window.localStorage.getItem(ONLINE_ROOM_REF_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as StoredImpRoomRef | null
    if (!parsed || parsed.userId !== userId || !parsed.roomId) return null
    if (now - parsed.savedAt > ROOM_REF_TTL_MS) {
      window.localStorage.removeItem(ONLINE_ROOM_REF_KEY)
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function clearOnlineImpRoomRef(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(ONLINE_ROOM_REF_KEY)
  } catch {
    /* ignore */
  }
}
