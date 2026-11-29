/**
 * Layered client cache for CAMPUS.
 *
 * Why this exists
 * ---------------
 * The Android app ships its JS/CSS inside the APK, so "loading" is almost
 * entirely *data* + *images*. Instagram feels instant because the last screen
 * is already on disk and the network only refreshes it. This module gives the
 * app the same shape:
 *
 *   memory (synchronous, per session)
 *     ↓
 *   IndexedDB (survives app restarts; localStorage fallback)
 *     ↓
 *   Supabase (source of truth, stale-while-revalidate)
 *
 * Strategies are chosen per data type by the caller:
 *
 *   - reference data (colleges, topics, clubs, caps)  → long TTL, SWR
 *   - the public feed                                  → short TTL, instant paint
 *   - a user's own profile                             → instant paint, refresh
 *   - anything security-sensitive (notifications, votes, quiz answers) is NOT
 *     cached here: those reads always hit the server.
 *
 * Scoping
 * -------
 * Every entry is namespaced by `scope` (a user id, or 'public'). Per-user rows
 * (liked flags, saved flags, drafts) must never leak between accounts, so the
 * caller passes the signed-in user's id and sign-out clears that scope.
 *
 * Failure policy
 * --------------
 * A cache is an optimisation, never a dependency: every storage call is
 * best-effort and swallowed. If IndexedDB is unavailable the module degrades to
 * memory + localStorage, and if both fail every read is simply a miss.
 */

type Stored = { v: unknown; t: number }

const DB_NAME = 'campus-cache'
const STORE = 'entries'
const DB_VERSION = 1
const VERSION = 'v1'

/** Keep the synchronous layer small; the durable layer holds the rest. */
const MEMORY_MAX = 160
const LS_PREFIX = 'campus.cache.'

export const DEFAULT_TTL = 5 * 60_000
export const DEFAULT_MAX_AGE = 7 * 24 * 60 * 60_000

export type CachePolicy = {
  /** Serve without any network while younger than this. */
  ttlMs?: number
  /** Serve stale (and revalidate in the background) up to this age. */
  maxAgeMs?: number
  /** Namespace: a user id for per-user rows, 'public' for shared rows. */
  scope?: string
}

export type CacheEntry<T> = { value: T; savedAt: number }

const memory = new Map<string, Stored>()
const inFlight = new Map<string, Promise<unknown>>()
const listeners = new Map<string, Set<(value: unknown) => void>>()

function fullKey(key: string, scope: string): string {
  return `${VERSION}:${scope}:${key}`
}

function remember(key: string, entry: Stored): void {
  memory.delete(key)
  memory.set(key, entry)
  while (memory.size > MEMORY_MAX) {
    const oldest = memory.keys().next().value
    if (oldest === undefined) break
    memory.delete(oldest)
  }
}

function emit(key: string, value: unknown): void {
  const set = listeners.get(key)
  if (!set) return
  for (const cb of [...set]) {
    try { cb(value) } catch { /* a listener must never break the writer */ }
  }
}

/* -------------------------------------------------------------------------- */
/* IndexedDB (with localStorage fallback)                                      */
/* -------------------------------------------------------------------------- */

let dbPromise: Promise<IDBDatabase | null> | null = null
const scopeEpoch = new Map<string, number>()

function epochFor(scope: string): number {
  return scopeEpoch.get(scope) ?? 0
}

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise(resolve => {
    if (typeof indexedDB === 'undefined') { dbPromise = null; resolve(null); return }
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => { dbPromise = null; resolve(null) }
      request.onblocked = () => { dbPromise = null; resolve(null) }
    } catch {
      dbPromise = null
      resolve(null)
    }
  })
  return dbPromise
}

function lsGet(key: string): Stored | null {
  try {
    const raw = localStorage.getItem(LS_PREFIX + key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Stored
    return parsed && typeof parsed.t === 'number' ? parsed : null
  } catch {
    return null
  }
}

function lsSet(key: string, entry: Stored): void {
  try { localStorage.setItem(LS_PREFIX + key, JSON.stringify(entry)) } catch { /* quota */ }
}

function lsDelete(key: string): void {
  try { localStorage.removeItem(LS_PREFIX + key) } catch { /* ignore */ }
}

async function idbGet(key: string): Promise<Stored | null> {
  const db = await openDb()
  if (!db) return lsGet(key)
  return new Promise(resolve => {
    try {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(key)
      request.onsuccess = () => resolve((request.result as Stored | undefined) ?? null)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function idbSet(key: string, entry: Stored): Promise<void> {
  const db = await openDb()
  if (!db) { lsSet(key, entry); return }
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).put(entry, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

async function idbDelete(key: string): Promise<void> {
  const db = await openDb()
  if (!db) { lsDelete(key); return }
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).delete(key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

async function idbKeys(): Promise<string[]> {
  const db = await openDb()
  if (!db) {
    const keys: string[] = []
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i)
        if (key?.startsWith(LS_PREFIX)) keys.push(key.slice(LS_PREFIX.length))
      }
    } catch { /* ignore */ }
    return keys
  }
  return new Promise(resolve => {
    try {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys()
      request.onsuccess = () => resolve((request.result as IDBValidKey[]).map(String))
      request.onerror = () => resolve([])
    } catch {
      resolve([])
    }
  })
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

/** Synchronous memory read — use it to paint the first frame of a screen. */
export function peek<T>(key: string, scope = 'public'): CacheEntry<T> | null {
  const entry = memory.get(fullKey(key, scope))
  return entry ? { value: entry.v as T, savedAt: entry.t } : null
}

/** Memory first, then the durable store. */
export async function get<T>(key: string, scope = 'public'): Promise<CacheEntry<T> | null> {
  const k = fullKey(key, scope)
  const hot = memory.get(k)
  if (hot) return { value: hot.v as T, savedAt: hot.t }
  const entry = await idbGet(k)
  if (!entry) return null
  remember(k, entry)
  return { value: entry.v as T, savedAt: entry.t }
}

/** Write through both layers. Never rejects. */
export async function set<T>(key: string, value: T, scope = 'public'): Promise<void> {
  const k = fullKey(key, scope)
  const entry: Stored = { v: value, t: Date.now() }
  remember(k, entry)
  await idbSet(k, entry)
  emit(k, value)
}

export async function drop(key: string, scope = 'public'): Promise<void> {
  const k = fullKey(key, scope)
  memory.delete(k)
  await idbDelete(k)
}

/**
 * Drop every entry whose key starts with `prefix` inside one scope.
 *
 * Used after a mutation that makes a cached *collection* wrong: a new post, a
 * deleted row, a membership change. The next read refetches instead of showing
 * something the server no longer agrees with.
 */
export async function invalidatePrefix(prefix: string, scope = 'public'): Promise<void> {
  const head = fullKey(prefix, scope)
  for (const key of [...memory.keys()]) {
    if (key.startsWith(head)) memory.delete(key)
  }
  const keys = await idbKeys()
  await Promise.all(keys.filter(key => key.startsWith(head)).map(idbDelete))
}

/** Remove every entry that belongs to one user (called on sign-out). */
export async function clearScope(scope: string): Promise<void> {
  scopeEpoch.set(scope, epochFor(scope) + 1)
  const prefix = `${VERSION}:${scope}:`
  for (const key of [...memory.keys()]) {
    if (key.startsWith(prefix)) memory.delete(key)
  }
  const keys = await idbKeys()
  await Promise.all(keys.filter(key => key.startsWith(prefix)).map(idbDelete))
}

export async function clearAll(): Promise<void> {
  for (const scope of scopeEpoch.keys()) scopeEpoch.set(scope, epochFor(scope) + 1)
  memory.clear()
  const keys = await idbKeys()
  await Promise.all(keys.map(idbDelete))
}

/** Observe background revalidations of one key (used by the feed). */
export function subscribe<T>(key: string, cb: (value: T) => void, scope = 'public'): () => void {
  const k = fullKey(key, scope)
  let set_ = listeners.get(k)
  if (!set_) { set_ = new Set(); listeners.set(k, set_) }
  const fn = cb as (value: unknown) => void
  set_.add(fn)
  return () => {
    set_?.delete(fn)
    if (set_?.size === 0) listeners.delete(k)
  }
}

/**
 * The workhorse: stale-while-revalidate.
 *
 *   fresh entry            → return it, no network
 *   stale but within maxAge→ return it now, refresh in the background
 *   missing / too old      → await the network
 *
 * Concurrent callers share one request, so a screen that mounts twice cannot
 * double-fetch. A failed background refresh keeps the stale value.
 */
export async function cached<T>(
  key: string,
  fetcher: () => Promise<T>,
  policy: CachePolicy = {},
): Promise<T> {
  const scope = policy.scope ?? 'public'
  const startEpoch = epochFor(scope)
  const ttl = policy.ttlMs ?? DEFAULT_TTL
  const maxAge = policy.maxAgeMs ?? DEFAULT_MAX_AGE
  const k = fullKey(key, scope)
  const entry = await get<T>(key, scope)
  const age = entry ? Date.now() - entry.savedAt : Number.POSITIVE_INFINITY

  if (entry && age <= ttl) return entry.value
  if (entry && age <= maxAge) {
    void revalidate(k, key, scope, fetcher, entry.value, startEpoch)
    return entry.value
  }
  return revalidate(k, key, scope, fetcher, undefined, startEpoch)
}

async function revalidate<T>(
  full: string,
  key: string,
  scope: string,
  fetcher: () => Promise<T>,
  fallback: T | undefined,
  startEpoch = epochFor(scope),
): Promise<T> {
  const running = inFlight.get(full)
  if (running) {
    return (fallback !== undefined ? Promise.resolve(fallback) : running) as Promise<T>
  }
  const task = (async () => {
    try {
      const value = await fetcher()
      if (epochFor(scope) !== startEpoch) return value
      await set(key, value, scope)
      return value
    } catch (error) {
      if (fallback !== undefined) return fallback
      throw error
    } finally {
      inFlight.delete(full)
    }
  })()
  inFlight.set(full, task)
  return fallback !== undefined ? Promise.resolve(fallback) : task
}

/** True when this device has a working durable store (diagnostics only). */
export async function available(): Promise<boolean> {
  return (await openDb()) !== null || typeof localStorage !== 'undefined'
}
