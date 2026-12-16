/**
 * Realtime multiplayer transport for Skribbl Campus.
 *
 * Security & Separation:
 * - Room state, scores, answers, and guesses flow exclusively from server RPCs + WAL.
 * - Transient drawing strokes use Supabase Broadcast validated per packet against
 *   the authoritative currentArtistId, currentTurnIndex, payload bounds, and rate limits.
 * - Integrates Phase 0 GameAudioManager & lifecycle (onAppPause/onAppResume) safely
 *   so backgrounded clients pause polling/heartbeats and resync canvas + state on return.
 */
import type { RealtimeChannel } from '@supabase/supabase-js'
import { supabase } from '../../../lib/supabase'
import { onAppPause, onAppResume } from '../../../platform/lifecycle'
import { extractOnlineUserIdsFromPresence } from '../../truth-or-dare/api/tdRealtime'
import type { SkDrawBroadcastPacket, SkRoomSnapshot, SkStroke } from '../types'
import {
  DrawRateLimiter,
  shouldAcceptSkSnapshot,
  validateDrawBroadcastPacket,
} from '../utils/skDrawProtocol'
import { formatSkRpcError, skGetRoomSnapshot, skTickRoom } from './skApi'

export type SkRealtimeStatus = 'connecting' | 'subscribed' | 'reconnecting' | 'error'

export type SkRoomControllerCallbacks = {
  roomId: string
  userId: string
  initialEventSeq?: number | null
  getAuthorityContext: () => {
    artistId: string | null
    turnIndex: number
    status: SkRoomSnapshot['status']
  }
  getArtistStrokesForSync: () => SkStroke[]
  onSnapshot: (snapshot: SkRoomSnapshot) => void
  onDrawPacket: (packet: SkDrawBroadcastPacket) => void
  onPresenceChange?: (onlineUserIds: Set<string>) => void
  onStatusChange?: (status: SkRealtimeStatus) => void
  onMembershipLost?: (reason: string) => void
  /** Optional DI hooks for deterministic multi-client & reconnect integration testing. */
  realtimeClient?: NonNullable<typeof supabase>
  fetchSnapshot?: (roomId: string) => Promise<SkRoomSnapshot>
  tickRoom?: (roomId: string) => Promise<SkRoomSnapshot>
  subscribePause?: (cb: () => void) => () => void
  subscribeResume?: (cb: () => void) => () => void
}

export type SkRoomTransport = {
  sendDrawPacket: (packet: SkDrawBroadcastPacket) => void
  sendSyncPulse: (eventSeq?: number) => void
  requestCanvasSync: (turnIndex: number) => void
  forceTick: () => Promise<void>
  dispose: () => void
}

export function subscribeSkRoom(opts: SkRoomControllerCallbacks): SkRoomTransport {
  const client = opts.realtimeClient ?? supabase
  if (!client || !opts.roomId || !opts.userId) {
    return {
      sendDrawPacket: () => {},
      sendSyncPulse: () => {},
      requestCanvasSync: () => {},
      forceTick: async () => {},
      dispose: () => {},
    }
  }
  const getSnapFn = opts.fetchSnapshot ?? skGetRoomSnapshot
  const tickFn = opts.tickRoom ?? skTickRoom
  const subPauseFn = opts.subscribePause ?? onAppPause
  const subResumeFn = opts.subscribeResume ?? onAppResume
  let disposed = false
  let lastAppliedSeq: number | null = opts.initialEventSeq ?? null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let tickTimer: ReturnType<typeof setInterval> | null = null
  let inFlight = false
  let queuedTick = false
  let isForeground = typeof document === 'undefined' ? true : !document.hidden
  const rateLimiter = new DrawRateLimiter()
  let lastTurnSeen = -1
  const lastCanvasSyncByRequester = new Map<string, number>()

  const channelTopic = `sk-room:${opts.roomId}`
  let channel: RealtimeChannel | null = null

  const applySnapshot = (snapshot: SkRoomSnapshot) => {
    if (disposed) return
    if (shouldAcceptSkSnapshot(lastAppliedSeq, snapshot)) {
      lastAppliedSeq = snapshot.eventSeq
      opts.onSnapshot(snapshot)
    }
  }

  const refreshAuthoritative = async (withTick: boolean) => {
    if (disposed) return
    if (inFlight) {
      queuedTick = queuedTick || withTick
      return
    }
    inFlight = true
    try {
      const snapshot = withTick
        ? await tickFn(opts.roomId)
        : await getSnapFn(opts.roomId)
      applySnapshot(snapshot)
    } catch (err) {
      if (disposed) return
      const msg = formatSkRpcError(err)
      if (/not active|join this room|join room first|not found|expired|not authorized|removed/i.test(msg)) {
        opts.onMembershipLost?.(msg)
      }
    } finally {
      inFlight = false
      if (queuedTick && !disposed) {
        const nextWithTick = queuedTick
        queuedTick = false
        void refreshAuthoritative(nextWithTick)
      }
    }
  }

  const scheduleRefresh = (withTick = false, delayMs = 65) => {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void refreshAuthoritative(withTick)
    }, delayMs)
  }

  const sendBroadcast = (event: string, payload: Record<string, unknown>) => {
    if (disposed || !channel) return
    void channel
      .send({
        type: 'broadcast',
        event,
        payload,
      })
      .catch(() => undefined)
  }

  const requestCanvasSync = (turnIndex: number) => {
    sendBroadcast('sk_canvas_sync_req', {
      requesterId: opts.userId,
      turnIndex,
      ts: Date.now(),
    })
  }

  channel = client
    .channel(channelTopic, {
      config: {
        presence: { key: opts.userId },
        broadcast: { self: false },
      },
    })
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'sk_rooms', filter: `id=eq.${opts.roomId}` },
      () => scheduleRefresh(false, 45),
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'sk_room_players', filter: `room_id=eq.${opts.roomId}` },
      () => scheduleRefresh(false, 65),
    )
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'sk_guesses', filter: `room_id=eq.${opts.roomId}` },
      () => scheduleRefresh(false, 35),
    )
    .on('broadcast', { event: 'sk_sync' }, payload => {
      if (disposed) return
      const seq = Number((payload?.payload as { eventSeq?: number } | undefined)?.eventSeq ?? 0)
      if (lastAppliedSeq === null || seq > lastAppliedSeq || seq === 0) {
        scheduleRefresh(false, 25)
      }
    })
    .on('broadcast', { event: 'sk_draw' }, payload => {
      if (disposed) return
      const authCtx = opts.getAuthorityContext()
      if (authCtx.status !== 'drawing') return
      if (authCtx.turnIndex !== lastTurnSeen) {
        lastTurnSeen = authCtx.turnIndex
        rateLimiter.reset()
      }
      const raw = (payload?.payload ?? payload) as unknown
      const valid = validateDrawBroadcastPacket(raw, {
        expectedArtistId: authCtx.artistId,
        expectedTurnIndex: authCtx.turnIndex,
        rateLimiter,
      })
      if (valid) {
        opts.onDrawPacket(valid)
      }
    })
    .on('broadcast', { event: 'sk_canvas_sync_req' }, payload => {
      if (disposed) return
      const req = (payload?.payload ?? payload) as { requesterId?: string; turnIndex?: number }
      if (!req?.requesterId || req.requesterId === opts.userId) return
      const authCtx = opts.getAuthorityContext()
      const now = Date.now()
      const prevSentAt = lastCanvasSyncByRequester.get(req.requesterId) ?? 0
      if (
        authCtx.status === 'drawing' &&
        authCtx.artistId === opts.userId &&
        req.turnIndex === authCtx.turnIndex &&
        now - prevSentAt >= 1500
      ) {
        const strokes = opts.getArtistStrokesForSync()
        if (strokes.length > 0) {
          if (lastCanvasSyncByRequester.size >= 24) {
            lastCanvasSyncByRequester.clear()
          }
          lastCanvasSyncByRequester.set(req.requesterId, now)
          sendBroadcast('sk_draw', {
            type: 'canvas_sync',
            senderId: opts.userId,
            turnIndex: authCtx.turnIndex,
            strokes,
          })
        }
      }
    })
    .on('presence', { event: 'sync' }, () => {
      if (disposed || !channel) return
      const st = channel.presenceState<{ userId?: string }>()
      opts.onPresenceChange?.(extractOnlineUserIdsFromPresence(st))
    })
    .on('presence', { event: 'join' }, () => {
      if (disposed || !channel) return
      const st = channel.presenceState<{ userId?: string }>()
      opts.onPresenceChange?.(extractOnlineUserIdsFromPresence(st))
    })
    .on('presence', { event: 'leave' }, () => {
      if (disposed || !channel) return
      const st = channel.presenceState<{ userId?: string }>()
      opts.onPresenceChange?.(extractOnlineUserIdsFromPresence(st))
    })

  opts.onStatusChange?.('connecting')
  channel.subscribe(status => {
    if (disposed) return
    if (status === 'SUBSCRIBED') {
      opts.onStatusChange?.('subscribed')
      void channel
        ?.track({ userId: opts.userId, at: Date.now() })
        .catch(() => undefined)
      void refreshAuthoritative(true).then(() => {
        const ctx = opts.getAuthorityContext()
        if (!disposed && ctx.status === 'drawing' && ctx.artistId !== opts.userId) {
          requestCanvasSync(ctx.turnIndex)
        }
      })
    } else if (status === 'CHANNEL_ERROR') {
      opts.onStatusChange?.('error')
    } else if (status === 'TIMED_OUT' || status === 'CLOSED') {
      opts.onStatusChange?.('reconnecting')
    }
  })

  const startTicker = () => {
    if (tickTimer || disposed) return
    // Periodic server tick drives heartbeats, progressive hints, turn timers, and failover
    tickTimer = setInterval(() => {
      if (!isForeground || disposed) return
      void refreshAuthoritative(true)
    }, 3500)
  }

  const stopTicker = () => {
    if (tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  }

  startTicker()

  const unsubPause = subPauseFn(() => {
    isForeground = false
    stopTicker()
  })

  const unsubResume = subResumeFn(() => {
    isForeground = true
    startTicker()
    if (!disposed) {
      void channel?.track({ userId: opts.userId, at: Date.now() }).catch(() => undefined)
      void refreshAuthoritative(true).then(() => {
        const ctx = opts.getAuthorityContext()
        if (!disposed && ctx.status === 'drawing' && ctx.artistId !== opts.userId) {
          requestCanvasSync(ctx.turnIndex)
        }
      })
    }
  })

  return {
    sendDrawPacket(packet) {
      sendBroadcast('sk_draw', packet as unknown as Record<string, unknown>)
    },
    sendSyncPulse(eventSeq) {
      sendBroadcast('sk_sync', { eventSeq: eventSeq ?? 0, ts: Date.now() })
    },
    requestCanvasSync,
    forceTick: () => refreshAuthoritative(true),
    dispose() {
      if (disposed) return
      disposed = true
      stopTicker()
      unsubPause()
      unsubResume()
      if (debounceTimer) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      if (channel) {
        const ch = channel
        channel = null
        void Promise.resolve(ch.untrack()).catch(() => undefined)
        void Promise.resolve(client.removeChannel(ch)).catch(() => undefined)
      }
    },
  }
}
