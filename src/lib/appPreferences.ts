/**
 * Persistent device-local UX preferences (haptics, data saver, reduce motion).
 * Safe to read & test in both Node/vitest and browser/Capacitor WebView.
 */

export const APP_PREFS_STORAGE_KEY = 'campus.app.preferences.v1'
const APP_PREFS_EVENT = 'campus:app-prefs-changed'

export type CallVideoQualityPref = 'low' | 'standard' | 'high'

export type AppPreferences = {
  hapticsEnabled: boolean
  dataSaver: boolean
  reduceMotion: boolean
  callDefaultCamera: boolean
  callDefaultMuted: boolean
  callAutoPip: boolean
  callVideoQuality: CallVideoQualityPref
}

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  hapticsEnabled: true,
  dataSaver: false,
  reduceMotion: false,
  callDefaultCamera: true,
  callDefaultMuted: false,
  callAutoPip: true,
  callVideoQuality: 'standard',
}

function defaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export function normalizeAppPreferences(raw: Partial<AppPreferences> | null | undefined): AppPreferences {
  const q = raw?.callVideoQuality
  const callVideoQuality: CallVideoQualityPref =
    q === 'low' || q === 'standard' || q === 'high' ? q : DEFAULT_APP_PREFERENCES.callVideoQuality
  return {
    hapticsEnabled: typeof raw?.hapticsEnabled === 'boolean' ? raw.hapticsEnabled : DEFAULT_APP_PREFERENCES.hapticsEnabled,
    dataSaver: typeof raw?.dataSaver === 'boolean' ? raw.dataSaver : DEFAULT_APP_PREFERENCES.dataSaver,
    reduceMotion: typeof raw?.reduceMotion === 'boolean' ? raw.reduceMotion : DEFAULT_APP_PREFERENCES.reduceMotion,
    callDefaultCamera: typeof raw?.callDefaultCamera === 'boolean' ? raw.callDefaultCamera : DEFAULT_APP_PREFERENCES.callDefaultCamera,
    callDefaultMuted: typeof raw?.callDefaultMuted === 'boolean' ? raw.callDefaultMuted : DEFAULT_APP_PREFERENCES.callDefaultMuted,
    callAutoPip: typeof raw?.callAutoPip === 'boolean' ? raw.callAutoPip : DEFAULT_APP_PREFERENCES.callAutoPip,
    callVideoQuality,
  }
}

export function readAppPreferences(storage: Storage | null = defaultStorage()): AppPreferences {
  if (!storage) return { ...DEFAULT_APP_PREFERENCES }
  try {
    const raw = storage.getItem(APP_PREFS_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_APP_PREFERENCES }
    return normalizeAppPreferences(JSON.parse(raw) as Partial<AppPreferences>)
  } catch {
    return { ...DEFAULT_APP_PREFERENCES }
  }
}

export function applyMotionPreference(reduceMotion = readAppPreferences().reduceMotion): void {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle('campus-reduce-motion', Boolean(reduceMotion))
}

export function updateAppPreferences(
  patch: Partial<AppPreferences>,
  storage: Storage | null = defaultStorage(),
): AppPreferences {
  const next = normalizeAppPreferences({ ...readAppPreferences(storage), ...patch })
  if (storage) {
    try {
      storage.setItem(APP_PREFS_STORAGE_KEY, JSON.stringify(next))
    } catch {
      /* ignore quota errors */
    }
  }
  applyMotionPreference(next.reduceMotion)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<AppPreferences>(APP_PREFS_EVENT, { detail: next }))
  }
  return next
}

export function isHapticsEnabled(): boolean {
  return readAppPreferences().hapticsEnabled
}

export function isDataSaverEnabled(): boolean {
  return readAppPreferences().dataSaver
}

export function subscribeAppPreferences(cb: (prefs: AppPreferences) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const handler = (ev: Event) => {
    const detail = (ev as CustomEvent<AppPreferences>).detail
    cb(detail ?? readAppPreferences())
  }
  window.addEventListener(APP_PREFS_EVENT, handler)
  return () => window.removeEventListener(APP_PREFS_EVENT, handler)
}
