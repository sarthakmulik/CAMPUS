import { isNativeApp } from './platform'

/** Light tactile pulse on native Android devices for likes & key interactions. */
export function tapHaptic(ms = 8): void {
  if (!isNativeApp) return
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(ms)
    }
  } catch {
    /* ignore blocked vibration */
  }
}
