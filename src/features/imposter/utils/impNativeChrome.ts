import { StatusBar, Style } from '@capacitor/status-bar'
import { isNativeApp } from '../../../platform/platform'

/**
 * Synchronizes native Android/iOS StatusBar appearance for full-screen Imposter
 * matches while preserving Capacitor 8 edge-to-edge safe insets (`--safe-inset-*`).
 */
export async function syncImpNativeFullscreenChrome(active: boolean): Promise<void> {
  if (!isNativeApp) return
  try {
    await StatusBar.setStyle({ style: active ? Style.Dark : Style.Default })
  } catch {
    /* ignore in unsupported runtimes / webviews */
  }
}
