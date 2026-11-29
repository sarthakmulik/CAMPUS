/**
 * Persistent image cache for the private `media` bucket.
 *
 * Why the browser cache is not enough
 * -----------------------------------
 * `media` objects are private, so every render mints a *signed* URL
 * (`.../object/sign/media/x.jpg?token=...`). The token changes on every mint,
 * which changes the URL, which means the WebView's HTTP cache treats yesterday's
 * copy as a different resource and downloads the bytes again. On a phone that
 * is the difference between a feed that paints instantly and one that pops in
 * image by image.
 *
 * Strategy
 * --------
 * CacheStorage keys the bytes by the *object path* (`user/post/x.jpg`), not by
 * the signed URL, so a new token still finds the old bytes. The path is only
 * ever resolved after a successful `createSignedUrl` — authorization still
 * happens on every launch (0051's rule: signing is the authorization act). A
 * revoked post therefore cannot be served from this cache, because its mint
 * fails first.
 *
 * Layers:
 *   - `memory`   object URLs for the current session (synchronous)
 *   - CacheStorage  durable blobs, LRU-pruned by the index below
 *
 * Everything is best-effort: no cache failure may block an image.
 */

const CACHE_NAME = 'campus-media-v1'
const INDEX_KEY = 'campus.media.index.v1'
const MAX_BYTES = 72 * 1024 * 1024
const MAX_ENTRIES = 260
const MAX_AGE_MS = 21 * 24 * 60 * 60_000
const WARM_CONCURRENCY = 3

type IndexEntry = { t: number; s: number }
type Index = Record<string, IndexEntry>

const memory = new Map<string, string>()
const warming = new Set<string>()
let index: Index | null = null
let saveTimer: number | undefined

function supported(): boolean {
  return typeof caches !== 'undefined' && typeof caches.open === 'function'
}

function loadIndex(): Index {
  if (index) return index
  try {
    const raw = localStorage.getItem(INDEX_KEY)
    index = raw ? (JSON.parse(raw) as Index) : {}
  } catch {
    index = {}
  }
  return index
}

function saveIndex(): void {
  if (typeof window === 'undefined') return
  if (saveTimer) window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    try { localStorage.setItem(INDEX_KEY, JSON.stringify(loadIndex())) } catch { /* quota */ }
  }, 400)
}

function cacheRequest(path: string): Request {
  // A synthetic https URL used only as a CacheStorage key. It deliberately does
  // not depend on location.origin: the Android WebView is https://localhost but
  // iOS Capacitor uses capacitor://localhost, which some CacheStorage builds
  // reject as a Request scheme.
  return new Request(`https://campus.local/__campus_media/${encodeURIComponent(path)}`, { method: 'GET' })
}

function touch(path: string): void {
  const idx = loadIndex()
  const entry = idx[path]
  if (entry) { entry.t = Date.now(); saveIndex() }
}

function totals(): { bytes: number; count: number } {
  const idx = loadIndex()
  let bytes = 0
  let count = 0
  for (const entry of Object.values(idx)) { bytes += entry.s; count += 1 }
  return { bytes, count }
}

/** Drop the least-recently-touched entries until the cache fits its budget. */
async function prune(): Promise<void> {
  if (!supported()) return
  const idx = loadIndex()
  const now = Date.now()
  const expired = Object.entries(idx).filter(([, entry]) => now - entry.t > MAX_AGE_MS)
  const { bytes, count } = totals()
  if (expired.length === 0 && bytes <= MAX_BYTES && count <= MAX_ENTRIES) return

  const ordered = Object.entries(idx).sort((a, b) => a[1].t - b[1].t)
  let liveBytes = bytes
  let liveCount = count
  const doomed: string[] = expired.map(([path]) => path)
  for (const [path, entry] of ordered) {
    if (liveBytes <= MAX_BYTES && liveCount <= MAX_ENTRIES) break
    if (doomed.includes(path)) continue
    doomed.push(path)
    liveBytes -= entry.s
    liveCount -= 1
  }
  if (doomed.length === 0) return
  try {
    const cache = await caches.open(CACHE_NAME)
    await Promise.all(doomed.map(path => cache.delete(cacheRequest(path)).catch(() => false)))
  } catch { /* ignore */ }
  for (const path of doomed) {
    delete idx[path]
    const hot = memory.get(path)
    if (hot) {
      memory.delete(path)
      try { URL.revokeObjectURL(hot) } catch { /* ignore */ }
    }
  }
  saveIndex()
}

/**
 * Return a displayable URL for an object path: a session object URL when the
 * bytes are already cached, otherwise null so the caller can use the signed
 * URL it just minted.
 */
export async function cachedMediaUrl(path: string): Promise<string | null> {
  const hot = memory.get(path)
  if (hot) { touch(path); return hot }
  if (!supported()) return null
  try {
    const cache = await caches.open(CACHE_NAME)
    const hit = await cache.match(cacheRequest(path))
    if (!hit) {
      // The browser may evict CacheStorage under pressure. Drop the stale
      // index entry so the caller warms the bytes again.
      const idx = loadIndex()
      if (idx[path]) { delete idx[path]; saveIndex() }
      return null
    }
    const blob = await hit.blob()
    if (!blob.size) return null
    const url = URL.createObjectURL(blob)
    memory.set(path, url)
    touch(path)
    return url
  } catch {
    return null
  }
}

const MAX_WARM_BYTES = 8 * 1024 * 1024

/**
 * Fetch an authorized URL and keep the bytes under the object path. Safe to
 * call for every rendered image (and chat voice notes when `allowAudio` is set);
 * duplicates and in-flight work are skipped.
 */
export async function warmMedia(
  path: string,
  remoteUrl: string,
  options: { allowAudio?: boolean; maxBytes?: number } = {},
): Promise<void> {
  if (!supported() || warming.has(path)) return
  const idx = loadIndex()
  const known = idx[path]
  if (known && Date.now() - known.t < MAX_AGE_MS) return // already on disk
  warming.add(path)
  try {
    const response = await fetch(remoteUrl, { credentials: 'omit' })
    if (!response.ok) return
    const blob = await response.blob()
    const limit = options.maxBytes ?? MAX_WARM_BYTES
    const allowedType = blob.type.startsWith('image/') || (options.allowAudio && blob.type.startsWith('audio/'))
    if (!blob.size || blob.size > limit || !allowedType) return
    const cache = await caches.open(CACHE_NAME)
    await cache.put(cacheRequest(path), new Response(blob, {
      headers: { 'Content-Type': blob.type, 'Content-Length': String(blob.size) },
    }))
    idx[path] = { t: Date.now(), s: blob.size }
    saveIndex()
    void prune()
  } catch {
    /* offline or CORS: the signed URL still renders this session */
  } finally {
    warming.delete(path)
  }
}

/**
 * Warm a handful of images ahead of time (next feed page, reels strip). This is
 * deliberately small: prefetching 40 images on a metered connection is worse
 * than loading 6 when they are about to be seen.
 */
export async function prefetchMedia(entries: Array<{ path: string; url: string }>): Promise<void> {
  if (!supported() || entries.length === 0) return
  const queue = entries.slice(0, 12)
  const workers = Array.from({ length: Math.min(WARM_CONCURRENCY, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift()
      if (next) await warmMedia(next.path, next.url)
    }
  })
  await Promise.all(workers)
}

/** Prefetch public-bucket images (avatars, covers) through the normal HTTP cache. */
export function prefetchPublicImages(urls: Array<string | null | undefined>, limit = 8): void {
  if (typeof Image === 'undefined') return
  const seen = new Set<string>()
  for (const url of urls) {
    if (!url || seen.has(url) || seen.size >= limit) continue
    seen.add(url)
    try {
      const image = new Image()
      image.decoding = 'async'
      image.src = url
    } catch { /* ignore */ }
  }
}

/** Drop every cached image (settings / storage pressure). */
export async function clearMediaCache(): Promise<void> {
  if (saveTimer) {
    window.clearTimeout(saveTimer)
    saveTimer = undefined
  }
  for (const url of memory.values()) {
    try { URL.revokeObjectURL(url) } catch { /* ignore */ }
  }
  memory.clear()
  index = {}
  try { localStorage.removeItem(INDEX_KEY) } catch { /* ignore */ }
  if (!supported()) return
  try { await caches.delete(CACHE_NAME) } catch { /* ignore */ }
}

/** Diagnostics for the staff console. */
export async function mediaCacheStats(): Promise<{ entries: number; bytes: number }> {
  const { bytes, count } = totals()
  return { entries: count, bytes }
}

/**
 * Ask Chromium to treat this origin's storage as persistent. Without it the
 * image cache is "best effort" and can be evicted when the phone runs low on
 * space; with it, a warm feed survives far longer. The API resolves false when
 * the platform declines — never an error.
 */
export function requestPersistentStorage(): void {
  try {
    const storage = navigator.storage as StorageManager & { persist?: () => Promise<boolean> }
    if (storage?.persist) void storage.persist().catch(() => undefined)
  } catch {
    /* unsupported WebView */
  }
}
