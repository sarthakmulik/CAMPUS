/**
 * Local session persistence for CAMPUS Truth or Dare (Phase 1 Pass & Play).
 * Preserves in-progress games across refreshes and "Save & Return to Home",
 * and heals stale/incomplete state pointers so screens never render blank.
 */
import type { TdGameState } from '../types'

const STORAGE_KEY = 'campus:truth_or_dare:local_session:v1'
const MAX_AGE_MS = 12 * 60 * 60 * 1000 // 12h session TTL

export function healTdState(parsed: TdGameState): TdGameState {
  const base: TdGameState = parsed.pendingSpin
    ? {
        ...parsed,
        pendingSpin: null,
        screen: parsed.selectedPlayerId ? 'player_reveal' : 'arena',
      }
    : parsed

  const hasEnoughPlayers = Array.isArray(base.players) && base.players.length >= 2
  const selectedExists = Boolean(
    base.selectedPlayerId && base.players.some(p => p.id === base.selectedPlayerId),
  )

  if (
    (base.screen === 'arena' ||
      base.screen === 'player_reveal' ||
      base.screen === 'challenge' ||
      base.screen === 'round_complete' ||
      base.screen === 'category_setup' ||
      base.screen === 'first_spinner_select') &&
    !hasEnoughPlayers
  ) {
    return { ...base, screen: 'pass_play_setup', selectedPlayerId: null }
  }

  if (base.screen === 'player_reveal' && !selectedExists) {
    return { ...base, screen: 'arena', selectedPlayerId: null }
  }
  if (base.screen === 'challenge' && (!selectedExists || !base.activePrompt || !base.activeChoice)) {
    return { ...base, screen: selectedExists ? 'player_reveal' : 'arena', activePrompt: null }
  }
  if (base.screen === 'round_complete' && (!selectedExists || !base.lastOutcome)) {
    return { ...base, screen: 'arena', selectedPlayerId: null, lastOutcome: null }
  }

  // Ensure spinner points to a seated player
  if (hasEnoughPlayers && (!base.currentSpinnerId || !base.players.some(p => p.id === base.currentSpinnerId))) {
    return { ...base, currentSpinnerId: base.players[0].id }
  }

  return base
}

export function readSavedTdSession(): TdGameState | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as TdGameState
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.players)) return null
    if (Date.now() - (parsed.updatedAt ?? 0) > MAX_AGE_MS) {
      window.localStorage.removeItem(STORAGE_KEY)
      return null
    }
    return healTdState(parsed)
  } catch {
    return null
  }
}

export function saveTdSession(state: TdGameState): void {
  if (typeof window === 'undefined') return
  try {
    // Navigating to 'home' via "Save & Return to Home" must NOT overwrite an
    // existing paused non-home session snapshot on disk.
    if (state.screen === 'home') return
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    /* ignore storage quota limits cleanly */
  }
}

export function clearTdSession(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    /* ignore cleanly */
  }
}
