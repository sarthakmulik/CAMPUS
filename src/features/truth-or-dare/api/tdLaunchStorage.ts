/**
 * Deep-link persistence and URL cleanup for Truth or Dare online launches
 * (`#game/td/<7CHAR_CODE>` and `#game/td-invite/<UUID>`).
 * Uses TTL-bounded localStorage so room codes & invites survive OAuth/PKCE redirects
 * and Capacitor Chrome Custom Tab auth flows safely, and scrubs only after handoff.
 */
import type { TdLaunchIntent } from './tdOnlineTypes'
import { isValidTdRoomCode, normalizeTdRoomCode } from './tdApi'

const PENDING_LAUNCH_KEY = 'campus:td:pending_launch:v1'
const LAUNCH_TTL_MS = 30 * 60 * 1000
const UUID_RE = /^[0-9a-f-]{32,36}$/i

function newAttemptId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `tdl_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

export function parseTdHashLaunch(hash: string): TdLaunchIntent | null {
  const trimmed = hash.trim()
  if (trimmed.startsWith('#game/td/')) {
    const code = normalizeTdRoomCode(trimmed.slice('#game/td/'.length))
    if (!isValidTdRoomCode(code)) return null
    return {
      kind: 'room_code',
      code,
      attemptId: newAttemptId(),
      savedAt: Date.now(),
    }
  }
  if (trimmed.startsWith('#game/td-invite/')) {
    const inviteId = trimmed.slice('#game/td-invite/'.length).trim()
    if (!UUID_RE.test(inviteId)) return null
    return {
      kind: 'invite',
      inviteId,
      attemptId: newAttemptId(),
      savedAt: Date.now(),
    }
  }
  return null
}

export function savePendingTdLaunch(intent: TdLaunchIntent): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PENDING_LAUNCH_KEY, JSON.stringify(intent))
  } catch {
    /* ignore storage errors cleanly */
  }
}

export function readPendingTdLaunch(): TdLaunchIntent | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(PENDING_LAUNCH_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as TdLaunchIntent
    if (!parsed || !parsed.attemptId) return null
    if (Date.now() - (parsed.savedAt ?? 0) > LAUNCH_TTL_MS) {
      window.localStorage.removeItem(PENDING_LAUNCH_KEY)
      return null
    }
    if (parsed.kind === 'room_code' && isValidTdRoomCode(parsed.code)) return parsed
    if (parsed.kind === 'invite' && UUID_RE.test(parsed.inviteId)) return parsed
    window.localStorage.removeItem(PENDING_LAUNCH_KEY)
    return null
  } catch {
    return null
  }
}

export function clearPendingTdLaunch(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(PENDING_LAUNCH_KEY)
  } catch {
    /* ignore cleanly */
  }
}

export function scrubTdLaunchHash(): void {
  if (typeof window === 'undefined') return
  try {
    const h = window.location.hash
    if (h.startsWith('#game/td/') || h.startsWith('#game/td-invite/')) {
      const next = window.location.pathname + window.location.search + '#games'
      window.history.replaceState(window.history.state, document.title, next)
    }
  } catch {
    /* ignore cleanly */
  }
}
