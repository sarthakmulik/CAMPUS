import { isNativeApp } from './platform'
import { isHapticsEnabled } from '../lib/appPreferences'

export type HapticCueKind = 'tick' | 'lock' | 'cancel' | 'confirm' | 'error'

type CampusHapticBridgeApi = {
  tick?: (ms: number) => void
  cue?: (kind: HapticCueKind) => void
}

/** Semantic Android hardware haptic cues using OS Taptic waveforms when available. */
export function hapticCue(kind: HapticCueKind): void {
  if (!isHapticsEnabled()) return
  if (!isNativeApp && (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function')) return
  try {
    const bridge = (window as unknown as { CampusHapticBridge?: CampusHapticBridgeApi }).CampusHapticBridge
    if (bridge?.cue) {
      bridge.cue(kind)
      return
    }
    const ms = kind === 'confirm' ? 24 : kind === 'cancel' || kind === 'error' ? 22 : kind === 'lock' ? 18 : 8
    if (bridge?.tick) {
      bridge.tick(ms)
      return
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(kind === 'cancel' ? [12, 24, 12] : ms)
    }
  } catch {
    /* ignore blocked vibration */
  }
}

/** Light tactile pulse on native Android hardware motor (zero permissions needed). */
export function tapHaptic(ms = 8): void {
  if (!isHapticsEnabled()) return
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
    hapticCue('tick')
    return
  }
  if (cue === 'ability') {
    hapticCue('lock')
    return
  }
  if (cue === 'capture') {
    hapticCue('confirm')
    window.setTimeout(() => hapticCue('lock'), 90)
    return
  }
  if (cue === 'alert') {
    hapticCue('error')
    window.setTimeout(() => hapticCue('error'), 140)
  }
}
