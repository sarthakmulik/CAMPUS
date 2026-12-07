export interface PresenceChannelLike {
  state?: string
  on: (
    event: 'presence',
    filter: { event: 'sync' },
    callback: () => void,
  ) => PresenceChannelLike
  subscribe: (callback: (status: string) => void) => PresenceChannelLike
  presenceState: () => Record<string, unknown>
  track: (payload: { seen_at: string }) => unknown
  untrack: () => unknown
}

export interface PresenceDeps {
  createChannel: (userId: string) => PresenceChannelLike | null
  removeChannel: (channel: PresenceChannelLike) => void
  attachLifecycle: (handlers: {
    onResume: () => void
    onPause: () => void
    onVisibilityOrOnline: () => void
    onNetworkChange?: (online: boolean) => void
  }) => () => void
  isDeviceOnline: () => boolean
  isDocumentVisible: () => boolean
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  heartbeatMs?: number
}

type PresenceSession = {
  userId: string
  appRefs: number
  listeners: Set<(onlineUserIds: string[]) => void>
  onlineIds: string[]
  channel: PresenceChannelLike | null
  subscribed: boolean
  tracked: boolean
  appForeground: boolean
  tearingDown: boolean
  retryAttempt: number
  retryTimer: unknown | null
  heartbeatTimer: unknown | null
  cleanupLifecycle: (() => void) | null
}

const RETRY_DELAYS_MS = [1500, 3000, 6000, 15000, 30000]

function extractOnlineIds(state: Record<string, unknown> | null | undefined): string[] {
  if (!state || typeof state !== 'object') return []
  const out: string[] = []
  for (const [id, metas] of Object.entries(state)) {
    if (!id) continue
    if (!Array.isArray(metas) || metas.length > 0) {
      out.push(id)
    }
  }
  out.sort()
  return out
}

function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Coordinates app-wide Supabase Realtime Presence on `'campus-online'` across
 * all app tabs/screens using a single ref-counted session with automatic
 * reconnect backoff, foreground keepalive, and clean untrack on pause/sign-out.
 */
export function createPresenceCoordinator(deps: PresenceDeps) {
  const scheduleTimeout = deps.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
  const cancelTimeout = deps.clearTimer ?? (h => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>))
  const heartbeatMs = deps.heartbeatMs ?? 25_000

  let activeSession: PresenceSession | null = null

  const clearTimers = (session: PresenceSession) => {
    if (session.retryTimer !== null) {
      cancelTimeout(session.retryTimer)
      session.retryTimer = null
    }
    if (session.heartbeatTimer !== null) {
      cancelTimeout(session.heartbeatTimer)
      session.heartbeatTimer = null
    }
  }

  const emit = (session: PresenceSession) => {
    const snapshot = session.onlineIds
    session.listeners.forEach(cb => cb(snapshot))
  }

  const syncFromChannel = (session: PresenceSession, channel: PresenceChannelLike) => {
    if (activeSession !== session || session.channel !== channel) return
    const next = extractOnlineIds(channel.presenceState())
    if (sameIds(session.onlineIds, next)) return
    session.onlineIds = next
    emit(session)
  }

  const teardown = (session: PresenceSession) => {
    session.tearingDown = true
    clearTimers(session)
    if (activeSession === session) activeSession = null
    if (session.cleanupLifecycle) {
      session.cleanupLifecycle()
      session.cleanupLifecycle = null
    }
    const ch = session.channel
    session.channel = null
    session.subscribed = false
    session.tracked = false
    if (ch) {
      try { void ch.untrack() } catch { /* channel may already be closed */ }
      deps.removeChannel(ch)
    }
  }

  const scheduleReconnect = (session: PresenceSession) => {
    if (activeSession !== session || session.tearingDown) return
    if (!session.appForeground || !deps.isDeviceOnline()) return
    if (session.retryTimer !== null) return
    const delay = RETRY_DELAYS_MS[Math.min(session.retryAttempt, RETRY_DELAYS_MS.length - 1)]
    session.retryAttempt += 1
    session.retryTimer = scheduleTimeout(() => {
      session.retryTimer = null
      if (activeSession !== session || session.tearingDown) return
      if (session.appForeground && deps.isDeviceOnline()) {
        connect(session)
      }
    }, delay)
  }

  const trackNow = (session: PresenceSession, channel: PresenceChannelLike) => {
    if (activeSession !== session || session.channel !== channel || session.tearingDown) return
    session.tracked = true
    try {
      const res = channel.track({ seen_at: new Date().toISOString() })
      if (res && typeof (res as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(res).then(
          outcome => {
            if (activeSession !== session || session.channel !== channel) return
            if (outcome === 'error' || outcome === 'timed out') {
              session.subscribed = false
              session.tracked = false
              scheduleReconnect(session)
            }
          },
          () => {
            if (activeSession !== session || session.channel !== channel) return
            session.subscribed = false
            session.tracked = false
            scheduleReconnect(session)
          },
        )
      }
    } catch {
      session.subscribed = false
      session.tracked = false
      scheduleReconnect(session)
    }
  }

  const scheduleHeartbeat = (session: PresenceSession) => {
    if (session.heartbeatTimer !== null) {
      cancelTimeout(session.heartbeatTimer)
      session.heartbeatTimer = null
    }
    if (heartbeatMs <= 0 || activeSession !== session || session.tearingDown) return
    session.heartbeatTimer = scheduleTimeout(() => {
      session.heartbeatTimer = null
      if (activeSession !== session || session.tearingDown) return
      if (session.appForeground && deps.isDeviceOnline()) {
        const ch = session.channel
        if (!ch || ch.state === 'closed' || ch.state === 'errored' || !session.subscribed) {
          connect(session)
        } else {
          if (session.tracked) trackNow(session, ch)
          scheduleHeartbeat(session)
        }
      }
    }, heartbeatMs)
  }

  const connect = (session: PresenceSession) => {
    if (activeSession !== session || session.tearingDown) return
    clearTimers(session)
    if (session.channel) {
      const old = session.channel
      session.channel = null
      session.subscribed = false
      session.tracked = false
      deps.removeChannel(old)
    }
    const channel = deps.createChannel(session.userId)
    if (!channel || activeSession !== session) return
    session.channel = channel
    channel
      .on('presence', { event: 'sync' }, () => {
        syncFromChannel(session, channel)
      })
      .subscribe(status => {
        if (activeSession !== session || session.channel !== channel || session.tearingDown) return
        if (status === 'SUBSCRIBED') {
          session.subscribed = true
          session.retryAttempt = 0
          syncFromChannel(session, channel)
          if (session.appForeground && deps.isDeviceOnline()) {
            trackNow(session, channel)
            scheduleHeartbeat(session)
          } else {
            session.tracked = false
            try { void channel.untrack() } catch { /* ignore */ }
          }
        } else if (status === 'CLOSED' || status === 'TIMED_OUT' || status === 'CHANNEL_ERROR') {
          session.subscribed = false
          session.tracked = false
          scheduleReconnect(session)
        }
      })
  }

  const reconcileTrackState = (session: PresenceSession) => {
    if (activeSession !== session || session.tearingDown) return
    const shouldTrack = session.appForeground && deps.isDeviceOnline()
    const ch = session.channel
    if (shouldTrack) {
      if (!ch || ch.state === 'closed' || ch.state === 'errored') {
        connect(session)
        return
      }
      if (session.subscribed) {
        // Always refresh track on foreground resume so silent dead sockets fail loudly & recover.
        trackNow(session, ch)
        syncFromChannel(session, ch)
        scheduleHeartbeat(session)
      } else {
        scheduleReconnect(session)
      }
    } else {
      clearTimers(session)
      if (ch && session.tracked) {
        session.tracked = false
        try { void ch.untrack() } catch { /* ignore */ }
      }
    }
  }

  const updateTrack = (session: PresenceSession, foreground: boolean) => {
    session.appForeground = foreground
    reconcileTrackState(session)
  }

  const acquire = (userId: string): PresenceSession | null => {
    if (!userId) return null
    if (activeSession && activeSession.userId !== userId) {
      teardown(activeSession)
    }
    if (activeSession) return activeSession

    const session: PresenceSession = {
      userId,
      appRefs: 0,
      listeners: new Set(),
      onlineIds: [],
      channel: null,
      subscribed: false,
      tracked: false,
      appForeground: deps.isDocumentVisible(),
      tearingDown: false,
      retryAttempt: 0,
      retryTimer: null,
      heartbeatTimer: null,
      cleanupLifecycle: null,
    }
    activeSession = session
    connect(session)
    if (!session.channel) {
      activeSession = null
      return null
    }
    session.cleanupLifecycle = deps.attachLifecycle({
      onResume: () => updateTrack(session, true),
      onPause: () => updateTrack(session, false),
      onVisibilityOrOnline: () => updateTrack(session, deps.isDocumentVisible()),
      onNetworkChange: () => reconcileTrackState(session),
    })
    return session
  }

  const maybeRelease = (session: PresenceSession) => {
    if (session.appRefs <= 0 && session.listeners.size === 0) {
      teardown(session)
    }
  }

  return {
    startOnlinePresence(myUserId: string): () => void {
      const session = acquire(myUserId)
      if (!session) return () => {}
      session.appRefs += 1
      return () => {
        session.appRefs = Math.max(0, session.appRefs - 1)
        maybeRelease(session)
      }
    },
    subscribeOnlinePresence(
      myUserId: string,
      onChange: (onlineUserIds: string[]) => void,
    ): () => void {
      const session = acquire(myUserId)
      if (!session) return () => {}
      session.listeners.add(onChange)
      if (session.onlineIds.length > 0) {
        onChange(session.onlineIds)
      }
      return () => {
        session.listeners.delete(onChange)
        maybeRelease(session)
      }
    },
  }
}
