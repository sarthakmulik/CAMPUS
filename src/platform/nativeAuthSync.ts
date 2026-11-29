import type { Session } from '@supabase/supabase-js'
import { supabase, supabaseAnonKey, supabaseUrl } from '../lib/supabase'
import { isNativeApp } from './platform'

type CampusAuthBridgeApi = {
  syncSession?: (
    url: string,
    anonKey: string,
    accessToken: string,
    refreshToken: string,
    userId: string,
    displayName: string,
  ) => void
  clearSession?: () => void
  consumeRefreshedTokens?: () => string
  ackRefreshedTokens?: () => void
}

function getBridge(): CampusAuthBridgeApi | null {
  if (!isNativeApp) return null
  return ((window as unknown as { CampusAuthBridge?: CampusAuthBridgeApi }).CampusAuthBridge) ?? null
}

/**
 * Push active Supabase JWT + refresh token into Android's MODE_PRIVATE
 * SharedPreferences so background BroadcastReceivers (inline notification
 * Reply / Like / Mark Read) work natively even when the app is killed.
 */
export function syncNativeAuthSession(session: Session | null, displayName?: string | null): void {
  const bridge = getBridge()
  if (!bridge) return
  if (!session?.access_token || !session.user?.id || !supabaseUrl || !supabaseAnonKey) {
    bridge.clearSession?.()
    return
  }
  try {
    bridge.syncSession?.(
      supabaseUrl,
      supabaseAnonKey,
      session.access_token,
      session.refresh_token ?? '',
      session.user.id,
      (displayName ?? '').trim() || 'You',
    )
  } catch {
    /* ignore WebView teardown races */
  }
}

export function clearNativeAuthSession(): void {
  try {
    getBridge()?.clearSession?.()
  } catch {
    /* ignore */
  }
}

let inFlightRefreshSync: Promise<void> | null = null

/**
 * If native ReplyReceiver rotated the Supabase refresh token in the background
 * while the WebView was paused/closed, apply the newer tokens immediately before
 * Supabase client reuses the stale refresh token. Only acks native storage after
 * setSession succeeds so transient offline errors never drop the fresh tokens.
 */
export async function applyNativeRefreshedTokens(): Promise<void> {
  if (!supabase) return
  if (inFlightRefreshSync) return inFlightRefreshSync
  const bridge = getBridge()
  const raw = bridge?.consumeRefreshedTokens?.()
  if (!raw) return
  inFlightRefreshSync = (async () => {
    try {
      const parsed = JSON.parse(raw) as { access_token?: string; refresh_token?: string }
      if (parsed.access_token && parsed.refresh_token) {
        const { error } = await supabase.auth.setSession({
          access_token: parsed.access_token,
          refresh_token: parsed.refresh_token,
        })
        if (!error) bridge?.ackRefreshedTokens?.()
      }
    } catch {
      /* keep existing WebView + native pending tokens if transient failure/malformed */
    } finally {
      inFlightRefreshSync = null
    }
  })()
  return inFlightRefreshSync
}
