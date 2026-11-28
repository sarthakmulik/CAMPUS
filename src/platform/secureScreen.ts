/**
 * Native Android screenshot & screen-recording guard via FLAG_SECURE.
 *
 * When a View-Once photo or video is open, `setSecureScreen(true)` adds
 * WindowManager.LayoutParams.FLAG_SECURE on the Android Activity window so
 * system screenshots, screen recordings, and app-switcher thumbnails are
 * blanked out at OS compositor level.
 *
 * On web browsers, falls back gracefully to a no-op (UI still blocks drag,
 * right-click, PiP, and warns on PrintScreen).
 */

declare global {
  interface Window {
    CampusSecureScreen?: {
      setSecure?: (secure: boolean) => void
    }
  }
}

export function setSecureScreen(secure: boolean): void {
  try {
    window.CampusSecureScreen?.setSecure?.(Boolean(secure))
  } catch {
    // non-fatal on web or older bridges
  }
}
