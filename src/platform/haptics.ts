import { isNativeApp } from './platform'

type CampusHapticBridgeApi = {
  tick?: (ms: number) => void
}

/** Light tactile pulse on native Android hardware motor (zero permissions needed). */
export function tapHaptic(ms = 8): void {
  if (!isNativeApp) return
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
