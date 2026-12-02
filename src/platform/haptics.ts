import { isNativeApp } from './platform'

type CampusHapticBridgeApi = {
  tick?: (ms: number) => void
}

/** Light tactile pulse on native Android hardware motor (zero permissions needed). */
export function tapHaptic(ms = 8): void {
  if (!isNativeApp && (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function')) return
  try {
    const bridge = (window as unknown as { CampusHapticBridge?: CampusHapticBridgeApi }).CampusHapticBridge
    if (bridge?.tick) {
      bridge.tick(ms)
      return
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(ms)
    }
  } catch {
    /* ignore blocked vibration */
  }
}

export type GameHapticCue = 'tap' | 'tick' | 'ability' | 'capture' | 'alert'

/** Rich tactile patterns tailored for CAMPUS Games events across Android + Web. */
export function gameHaptic(cue: GameHapticCue): void {
  if (cue === 'tap' || cue === 'tick') {
    tapHaptic(8)
    return
  }
  if (cue === 'ability') {
    tapHaptic(16)
    return
  }
  if (cue === 'capture') {
    tapHaptic(26)
    window.setTimeout(() => tapHaptic(18), 90)
    return
  }
  if (cue === 'alert') {
    tapHaptic(24)
    window.setTimeout(() => tapHaptic(24), 140)
  }
}
