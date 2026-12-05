/**
 * Runtime aspect-ratio cache + bounded image/poster decoder.
 *
 * Keeps media boxes locked to each asset's true dimensions across signed-URL
 * refreshes, tab switches, and infinite-scroll revisits — eliminating layout
 * shifts (CLS) without changing any backend schema.
 */

export type MediaDimSource = 'url' | 'poster' | 'image' | 'video'

export type MediaDims = {
  width: number
  height: number
  ratio: number
  source?: MediaDimSource
  updatedAt: number
}

const SOURCE_PRIORITY: Record<MediaDimSource, number> = {
  url: 0,
  poster: 1,
  image: 2,
  video: 3,
}

const STORAGE_KEY = 'campus.media.dims.v1'
const MAX_MEM_ENTRIES = 600
const MAX_STORAGE_ENTRIES = 260
const DEFAULT_PROBE_CONCURRENCY = 3

const memoryCache = new Map<string, MediaDims>()
const warmedSessionKeys = new Set<string>()
const inFlightProbes = new Map<string, Promise<MediaDims | null>>()
const listeners = new Set<() => void>()

let storageLoaded = false
let persistTimer: number | null = null

export function canonicalMediaKey(source: string | null | undefined): string {
  const raw = (source ?? '').trim()
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    // Strip ephemeral query/hash tokens so signed URL refreshes reuse the same entry.
    return `${parsed.origin.toLowerCase()}${parsed.pathname}`
  } catch {
    return raw.split('#')[0].split('?')[0]
  }
}

export function extractDimensionsFromUrl(source: string | null | undefined): MediaDims | null {
  const clean = canonicalMediaKey(source)
  if (!clean) return null
  const match = clean.match(/(?:^|[-_/])w?(\d{2,4})x(\d{2,4})(?:\.[a-z0-9]+)?$/i)
  if (!match) return null
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 16 || height < 16) return null
  return { width, height, ratio: clampFeedAspectRatio(width / height), source: 'url', updatedAt: Date.now() }
}

/**
 * Clamp extreme outliers (panoramas / ultra-tall strips) cleanly so a feed slot
 * never collapses into an unreadable sliver or blows past mobile viewports.
 */
export function clampFeedAspectRatio(rawRatio: number): number {
  if (!Number.isFinite(rawRatio) || rawRatio <= 0) return 0.8
  return Math.max(0.54, Math.min(1.91, Number(rawRatio.toFixed(4))))
}

/**
 * Return true only when intrinsic media dimensions genuinely match 16:9
 * widescreen (with minor encoder/pixel rounding tolerance), excluding 4:3,
 * 3:2, 16:10, 1:1, 3:4, portrait, and 21:9 ultrawide.
 */
export function isLandscape16x9(
  dims: Pick<MediaDims, 'width' | 'height'> | null | undefined,
): boolean {
  if (!dims || !Number.isFinite(dims.width) || !Number.isFinite(dims.height)) return false
  if (dims.width <= 0 || dims.height <= 0) return false
  const rawRatio = dims.width / dims.height
  return rawRatio >= 1.68 && rawRatio <= 1.88
}

/**
 * Return true ONLY when intrinsic media dimensions genuinely match 9:16
 * vertical orientation (~0.5625, with minor encoder/pixel rounding tolerance),
 * excluding 3:4 (0.75), 4:5 (0.8), 1:1, 4:3, and 16:9.
 */
export function isPortrait9x16(
  dims: Pick<MediaDims, 'width' | 'height'> | null | undefined,
): boolean {
  if (!dims || !Number.isFinite(dims.width) || !Number.isFinite(dims.height)) return false
  if (dims.width <= 0 || dims.height <= 0) return false
  const rawRatio = dims.width / dims.height
  return rawRatio >= 0.50 && rawRatio <= 0.63
}

function hydrateStorageOnce(): void {
  if (storageLoaded) return
  storageLoaded = true
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, [number, number, number?]> | null
    if (!parsed || typeof parsed !== 'object') return
    for (const [key, tuple] of Object.entries(parsed)) {
      if (!Array.isArray(tuple) || tuple.length < 2) continue
      const w = Number(tuple[0])
      const h = Number(tuple[1])
      if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) continue
      memoryCache.set(key, {
        width: w,
        height: h,
        ratio: clampFeedAspectRatio(w / h),
        source: 'poster',
        updatedAt: typeof tuple[2] === 'number' ? tuple[2] : 0,
      })
    }
  } catch { /* corrupt/blocked storage falls back to in-memory only */ }
}

function schedulePersist(): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  if (persistTimer !== null) return
  persistTimer = window.setTimeout(() => {
    persistTimer = null
    try {
      const recent = Array.from(memoryCache.entries())
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(0, MAX_STORAGE_ENTRIES)
      const compact: Record<string, [number, number, number]> = {}
      for (const [key, dims] of recent) {
        compact[key] = [dims.width, dims.height, dims.updatedAt]
      }
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(compact))
    } catch { /* ignore quota / private-browsing errors */ }
  }, 300)
}

function notifyListeners(): void {
  listeners.forEach(fn => {
    try { fn() } catch { /* listener failure must not break siblings */ }
  })
}

export function getCachedMediaDims(
  sources: Array<string | null | undefined>,
): MediaDims | null {
  hydrateStorageOnce()
  for (const src of sources) {
    const key = canonicalMediaKey(src)
    if (!key) continue
    const hit = memoryCache.get(key)
    if (hit) return hit
    const fromUrl = extractDimensionsFromUrl(src)
    if (fromUrl) {
      memoryCache.set(key, fromUrl)
      return fromUrl
    }
  }
  return null
}

export function recordMediaDims(
  sources: Array<string | null | undefined>,
  width: number,
  height: number,
  sourceKind: MediaDimSource = 'image',
): MediaDims | null {
  hydrateStorageOnce()
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  const dims: MediaDims = {
    width: Math.round(width),
    height: Math.round(height),
    ratio: clampFeedAspectRatio(width / height),
    source: sourceKind,
    updatedAt: Date.now(),
  }
  const nextPrio = SOURCE_PRIORITY[sourceKind] ?? 1
  let changed = false
  let bestResult: MediaDims = dims
  for (const src of sources) {
    const key = canonicalMediaKey(src)
    if (!key) continue
    const prev = memoryCache.get(key)
    const prevPrio = prev?.source ? SOURCE_PRIORITY[prev.source] : 1
    // Never let a lower-precedence poster/url probe overwrite intrinsic video dimensions.
    if (prev && prevPrio > nextPrio) {
      bestResult = prev
      continue
    }
    if (!prev || prev.width !== dims.width || prev.height !== dims.height || prevPrio !== nextPrio) {
      changed = true
    }
    if (memoryCache.has(key)) memoryCache.delete(key)
    memoryCache.set(key, dims)
    while (memoryCache.size > MAX_MEM_ENTRIES) {
      const oldestKey = memoryCache.keys().next().value
      if (!oldestKey) break
      memoryCache.delete(oldestKey)
    }
  }
  if (changed) {
    schedulePersist()
    notifyListeners()
  }
  return bestResult
}

export function defaultAspectRatioForPost(
  kind: 'post' | 'reel' | 'poll' | 'confession' | string,
  slideCount: number,
): number {
  if (slideCount > 1) return 1
  if (kind === 'reel') return 9 / 16
  // 4:5 editorial ratio minimizes vertical jump across portrait and landscape shots.
  return 0.8
}

export function subscribeMediaDims(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function resetMediaDimsCacheForTest(): void {
  memoryCache.clear()
  warmedSessionKeys.clear()
  inFlightProbes.clear()
  if (persistTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(persistTimer)
    persistTimer = null
  }
  storageLoaded = true
}

// Bounded FIFO image-decode queue so lookahead preloading never saturates mobile connections.
let activeProbes = 0
const waitingProbes: Array<() => void> = []

function withProbeSlot<T>(task: () => Promise<T>, concurrency = DEFAULT_PROBE_CONCURRENCY): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      activeProbes += 1
      task()
        .then(resolve, reject)
        .finally(() => {
          activeProbes = Math.max(0, activeProbes - 1)
          const next = waitingProbes.shift()
          if (next) next()
        })
    }
    if (activeProbes < concurrency) run()
    else waitingProbes.push(run)
  })
}

/**
 * Warm an image URL into the browser's decoded image cache AND store its exact
 * intrinsic dimensions under both its canonical and runtime URL keys.
 */
export function probeAndWarmImage(
  resolvedUrl: string,
  canonicalKeys: Array<string | null | undefined> = [],
  sourceKind: MediaDimSource = 'image',
): Promise<MediaDims | null> {
  const cleanResolved = (resolvedUrl ?? '').trim()
  if (!cleanResolved) return Promise.resolve(null)
  const keys = Array.from(new Set([...canonicalKeys, cleanResolved].map(k => (k ?? '').trim()).filter(Boolean)))
  const cached = getCachedMediaDims(keys)
  const inflightKey = canonicalMediaKey(keys[0] ?? cleanResolved) || cleanResolved
  if (warmedSessionKeys.has(inflightKey) && cached) return Promise.resolve(cached)
  const existing = inFlightProbes.get(inflightKey)
  if (existing) return existing
  if (typeof Image === 'undefined') return Promise.resolve(cached)

  const pending = withProbeSlot(() => new Promise<MediaDims | null>(resolve => {
    const img = new Image()
    img.decoding = 'async'
    let settled = false
    const finish = (result: MediaDims | null) => {
      if (settled) return
      settled = true
      inFlightProbes.delete(inflightKey)
      resolve(result)
    }
    img.onload = () => {
      warmedSessionKeys.add(inflightKey)
      const dims = recordMediaDims(keys, img.naturalWidth, img.naturalHeight, sourceKind)
      if (typeof img.decode === 'function') {
        img.decode().catch(() => {}).finally(() => finish(dims))
      } else {
        finish(dims)
      }
    }
    img.onerror = () => finish(cached)
    img.src = cleanResolved
  }))

  inFlightProbes.set(inflightKey, pending)
  return pending
}
