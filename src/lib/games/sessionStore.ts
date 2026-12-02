/**
 * Lightweight active game session persistence so Android users who hit Back,
 * switch apps, or open a notification can resume their live Lobby or Match
 * in one tap without losing progress.
 */

export type ActiveGameSession = {
  userId: string
  roomId: string
  roomCode: string
  roomName: string
  matchId: string | null
  updatedAt: number
}

const STORAGE_KEY = 'campus:active_game_session'
const SESSION_EVENT = 'campus:game-session'
const MAX_AGE_MS = 4 * 60 * 60 * 1000 // 4h room TTL

export function readActiveGameSession(expectedUserId?: string | null): ActiveGameSession | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as ActiveGameSession
    if (!parsed?.roomId || !parsed?.userId) return null
    if (Date.now() - (parsed.updatedAt ?? 0) > MAX_AGE_MS) {
      window.localStorage.removeItem(STORAGE_KEY)
      return null
    }
    if (expectedUserId && parsed.userId !== expectedUserId) return null
    return parsed
  } catch {
    return null
  }
}

export function saveActiveGameSession(session: Omit<ActiveGameSession, 'updatedAt'>): void {
  if (typeof window === 'undefined') return
  try {
    const existing = readActiveGameSession(session.userId)
    if (
      existing &&
      existing.roomId === session.roomId &&
      existing.roomCode === session.roomCode &&
      existing.roomName === session.roomName &&
      existing.matchId === session.matchId
    ) {
      return
    }
    const next: ActiveGameSession = { ...session, updatedAt: Date.now() }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    window.dispatchEvent(new Event(SESSION_EVENT))
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export function clearActiveGameSession(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(STORAGE_KEY)
    window.dispatchEvent(new Event(SESSION_EVENT))
  } catch {
    // Ignore cleanly
  }
}

export function subscribeActiveGameSession(
  userId: string | null | undefined,
  onChange: (session: ActiveGameSession | null) => void,
): () => void {
  const emit = () => onChange(readActiveGameSession(userId))
  emit()
  window.addEventListener(SESSION_EVENT, emit)
  window.addEventListener('storage', emit)
  return () => {
    window.removeEventListener(SESSION_EVENT, emit)
    window.removeEventListener('storage', emit)
  }
}
