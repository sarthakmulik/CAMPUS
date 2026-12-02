import { lazy, type ComponentType } from 'react'

const RELOAD_STAMP_KEY = 'campus:chunk_reload_at'
const RELOAD_COOLDOWN_MS = 15_000

function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return (
    msg.includes('Failed to fetch dynamically imported module') ||
    msg.includes('Importing a module script failed') ||
    msg.includes('error loading dynamically imported module') ||
    msg.includes('Unable to preload CSS') ||
    msg.includes('ChunkLoadError')
  )
}

/**
 * Triggers at most one hard reload per 15s when Cloudflare/CDN deploys invalidate
 * previously loaded hashed chunk manifests in an open browser tab.
 * Returns true when a reload was initiated so callers can avoid flashing errors.
 */
export function triggerSingleChunkReload(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const raw = window.sessionStorage.getItem(RELOAD_STAMP_KEY)
    const last = raw ? Number(raw) : 0
    if (Number.isFinite(last) && Date.now() - last < RELOAD_COOLDOWN_MS) {
      return false
    }
    window.sessionStorage.setItem(RELOAD_STAMP_KEY, String(Date.now()))
    window.location.reload()
    return true
  } catch {
    return false
  }
}

/** Register global Vite preload recovery so stale open tabs self-heal across deploys. */
export function installChunkRecovery(): void {
  if (typeof window === 'undefined') return
  window.addEventListener('vite:preloadError', event => {
    event.preventDefault()
    triggerSingleChunkReload()
  })
}

/**
 * Drop-in replacement for React.lazy() that retries transient chunk fetches once
 * and triggers a guarded single-shot reload if an app deploy pruned old chunk files.
 */
export function lazyWithRetry<T extends ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
) {
  return lazy(async () => {
    try {
      return await importer()
    } catch (firstErr) {
      if (!isChunkLoadError(firstErr)) throw firstErr
      await new Promise(resolve => setTimeout(resolve, 250))
      try {
        return await importer()
      } catch (secondErr) {
        if (isChunkLoadError(secondErr) && triggerSingleChunkReload()) {
          // Hold suspense while the browser navigates to the fresh index.html
          return await new Promise<{ default: T }>(() => {})
        }
        throw secondErr
      }
    }
  })
}
