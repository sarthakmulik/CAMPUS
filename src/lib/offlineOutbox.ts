/**
 * Offline Action Outbox — buffers idempotent likes & bookmarks when an Android
 * user taps inside a Wi-Fi/cellular dead zone, then replays sequentially on
 * reconnect or app resume.
 *
 * Strictly skips queueing for authorization/RLS failures so denied writes
 * still fail loudly rather than sitting in a retry loop.
 */

import * as clientCache from './cache'
import { onAppResume } from '../platform/lifecycle'

export type OutboxAction =
  | {
      key: string
      kind: 'like'
      userId: string
      postId: string
      liked: boolean
      queuedAt: number
    }
  | {
      key: string
      kind: 'save'
      userId: string
      targetKind: 'post' | 'reel'
      targetId: string
      saved: boolean
      queuedAt: number
    }
  | {
      key: string
      kind: 'pulse_quiz'
      userId: string
      quizId: string
      version: number
      answers: number[]
      resultKey: number
      queuedAt: number
    }
  | {
      key: string
      kind: 'pulse_vote'
      userId: string
      instanceId: string
      optionIndex: number
      queuedAt: number
    }
  | {
      key: string
      kind: 'pulse_react'
      userId: string
      statementId: string
      reaction: number | null
      queuedAt: number
    }

const OUTBOX_KEY = 'offline:outbox:v1'
const MAX_ITEMS = 60

type FlushHandler = (action: OutboxAction) => Promise<void>
let boundHandler: FlushHandler | null = null
let activeScope = 'anon'
let initialized = false
let flushing = false

export function isLikelyNetworkError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true
  const msg = String((err as { message?: string } | null)?.message ?? err ?? '').toLowerCase()
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('offline') ||
    msg.includes('not connected')
  )
}

export async function readOutbox(scope = activeScope): Promise<OutboxAction[]> {
  if (!scope || scope === 'anon') return []
  const hit = await clientCache.get<OutboxAction[]>(OUTBOX_KEY, scope)
  return Array.isArray(hit?.value) ? hit.value : []
}

async function writeOutbox(items: OutboxAction[], scope = activeScope): Promise<void> {
  if (!scope || scope === 'anon') return
  if (items.length === 0) {
    await clientCache.drop(OUTBOX_KEY, scope)
  } else {
    await clientCache.set(OUTBOX_KEY, items.slice(-MAX_ITEMS), scope)
  }
}

export async function enqueueOutboxAction(action: OutboxAction): Promise<number> {
  if (!action.userId || action.userId === 'anon') return 0
  const current = await readOutbox(action.userId)
  // Deduplicate by logical target key so rapid like -> unlike keeps final intent
  const filtered = current.filter(item => item.key !== action.key)
  filtered.push(action)
  await writeOutbox(filtered, action.userId)
  return filtered.length
}

export function initOutboxSync(scope: string | null, handler: FlushHandler): () => void {
  const nextScope = scope || 'anon'
  if (activeScope !== nextScope) initialized = false
  activeScope = nextScope
  boundHandler = handler
  if (typeof window === 'undefined') return () => undefined

  const trigger = () => { void flushOutbox() }
  window.addEventListener('online', trigger)
  const offResume = onAppResume(trigger)

  let bootTimer: number | undefined
  if (!initialized) {
    initialized = true
    if (navigator.onLine) bootTimer = window.setTimeout(trigger, 1200)
  }

  return () => {
    if (bootTimer) window.clearTimeout(bootTimer)
    window.removeEventListener('online', trigger)
    offResume()
    if (activeScope === nextScope) boundHandler = null
  }
}

export async function flushOutbox(scope = activeScope): Promise<number> {
  if (flushing || !boundHandler || !scope || scope === 'anon') return 0
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 0

  flushing = true
  try {
    const queue = await readOutbox(scope)
    if (queue.length === 0) return 0

    const remaining: OutboxAction[] = []
    const processedMap = new Map<string, number>()
    let succeeded = 0
    for (let i = 0; i < queue.length; i++) {
      const item = queue[i]
      if (item.userId !== scope) continue
      try {
        await boundHandler(item)
        processedMap.set(item.key, item.queuedAt)
        succeeded += 1
      } catch (err) {
        if (isLikelyNetworkError(err)) {
          // Network still flaky: preserve remaining tail in order
          for (const tail of queue.slice(i)) {
            processedMap.set(tail.key, tail.queuedAt)
            remaining.push(tail)
          }
          break
        }
        processedMap.set(item.key, item.queuedAt)
        // Authorization / deleted target: drop permanently instead of looping
      }
    }
    // Preserve any new actions enqueued while flushing was awaiting the network.
    const latest = await readOutbox(scope)
    const concurrent = latest.filter(item => {
      if (item.userId !== scope) return false
      const snapTs = processedMap.get(item.key)
      return snapTs === undefined || item.queuedAt > snapTs
    })
    const remainingKeys = new Set(remaining.map(r => r.key))
    const merged = [
      ...remaining.filter(r => !concurrent.some(c => c.key === r.key)),
      ...concurrent.filter(c => remainingKeys.has(c.key) || !processedMap.has(c.key) || (processedMap.get(c.key) ?? 0) < c.queuedAt),
    ]
    await writeOutbox(merged, scope)
    if (succeeded > 0 && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try {
        window.dispatchEvent(new CustomEvent('campus:outbox-synced', { detail: { scope, succeeded } }))
      } catch { /* non-browser test stub */ }
    }
    return succeeded
  } finally {
    flushing = false
  }
}
