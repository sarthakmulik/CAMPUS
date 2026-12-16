import { App as CapacitorApp } from '@capacitor/app'
import type { PluginListenerHandle } from '@capacitor/core'
import { isNativeApp } from './platform'

/**
 * Foreground/background signals that work on BOTH shells. iOS WKWebView does
 * not reliably fire visibilitychange when the app is backgrounded, so native
 * builds use Capacitor's appStateChange; browsers keep visibilitychange.
 * Realtime sockets die silently in the background — consumers re-read their
 * authoritative data on resume because postgres_changes never replays
 * events missed while disconnected.
 */

function registerAppState(matchActive: boolean, callback: () => void): () => void {
  let active = true
  let handle: PluginListenerHandle | null = null
  void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
    if (active && isActive === matchActive) callback()
  })
    .then(h => {
      if (!active) void h.remove().catch(() => {})
      else handle = h
    })
    .catch(() => {})
  return () => {
    active = false
    if (handle) {
      const h = handle
      handle = null
      void h.remove().catch(() => {})
    }
  }
}

export function onAppResume(callback: () => void): () => void {
  if (isNativeApp) return registerAppState(true, callback)
  if (typeof document === 'undefined') return () => {}
  const onVisible = () => { if (!document.hidden) callback() }
  document.addEventListener('visibilitychange', onVisible)
  return () => document.removeEventListener('visibilitychange', onVisible)
}

export function onAppPause(callback: () => void): () => void {
  if (isNativeApp) return registerAppState(false, callback)
  if (typeof document === 'undefined') return () => {}
  const onHidden = () => { if (document.hidden) callback() }
  document.addEventListener('visibilitychange', onHidden)
  return () => document.removeEventListener('visibilitychange', onHidden)
}