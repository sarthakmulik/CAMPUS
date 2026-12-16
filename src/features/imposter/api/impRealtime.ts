/**
 * Realtime multiplayer controller for Imposter: Campus Edition.
 * Authoritative room state & transitions run exclusively via Postgres RPCs + WAL,
 * paired with Presence online tracking, Broadcast sync nudges, and Phase 0
 * lifecycle pause/resume safety.
 */
import type { RealtimeChannel } from '@supabase/supabase-js'
import { supabase } from '../../../lib/supabase'
import { onAppPause, onAppResume } from '../../../platform/lifecycle'
import { extractOnlineUserIdsFromPresence } from '../../truth-or-dare/api/tdRealtime'
import type { ImpRoomSnapshot } from '../types'
import { shouldAcceptImpSnapshot } from '../utils/imposterRules'
import { formatImpRpcError, impGetRoomSnapshot, impTickRoom } from './impApi'

export type ImpRealtimeStatus = 'connecting' | 'subscribed' | 'reconnecting' | 'error'

export type ImpRoomCallbacks = {
  roomId: string
  userId: string
  initialEventSeq?: number | null
  onSnapshot: (snapshot: ImpRoomSnapshot) => void
  onPresenceChange?: (onlineUserIds: Set<string>) => void
  onStatusChange?: (status: ImpRealtimeStatus) => void
  onMembershipLost?: (reason: string) => void
  /** Optional DI hooks for deterministic multi-client automated tests. */
  realtimeClient?: NonNullable<typeof supabase>
  fetchSnapshot?: (roomId: string) => Promise<ImpRoomSnapshot>
  tickRoom?: (roomId: string) => Promise<ImpRoomSnapshot>
  subscribePause?: (cb: () => void) => () => void
  subscribeResume?: (cb: () => void) => () => void
}

export type ImpRoomTransport = {
  sendSyncPulse: (eventSeq?: number) => void
  forceTick: () => Promise<void>
  dispose: () => void
}

export function subscribeImpRoom(opts: ImpRoomCallbacks): ImpRoomTransport {
  const client = opts.realtimeClient ?? supabase
  if (!client || !opts.roomId || !opts.userId) {
    return {
      sendSyncPulse: () => {},
      forceTick: async () => {},
      dispose: () => {},
    }
  }

  const getSnapFn = opts.fetchSnapshot ?? impGetRoomSnapshot
  const tickFn = opts.tickRoom ?? impTickRoom
  const subPauseFn = opts.subscribePause ?? onAppPause
  const subResumeFn = opts.subscribeResume ?? onAppResume

  let disposed = false
  let lastAppliedSeq: number | null = opts.initialEventSeq ?? null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let tickTimer: ReturnType<typeof setInterval> | null = null
  let inFlight = false
  let queuedTick = false
  let isForeground = typeof document === 'undefined' ? true : !document.hidden
  let channel: RealtimeChannel | null = null

  const applySnapshot = (snapshot: ImpRoomSnapshot) => {
    if (disposed) return
    if (shouldAcceptImpSnapshot(lastAppliedSeq, snapshot)) {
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
      const next = withTick ? await tickFn(opts.roomId) : await getSnapFn(opts.roomId)
      applySnapshot(next)
    } catch (err) {
      if (disposed) return
      const msg = formatImpRpcError(err)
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

  const scheduleRefresh = (withTick = false, delayMs = 60) => {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void refreshAuthoritative(withTick)
    }, delayMs)
  }

  channel = client
    .channel(`imp-room:${opts.roomId}`, {
      config: {
        presence: { key: opts.userId },
        broadcast: { self: false },
      },
    })
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'imp_rooms', filter: `id=eq.${opts.roomId}` },
      () => scheduleRefresh(false, 45),
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'imp_room_players', filter: `room_id=eq.${opts.roomId}` },
      () => scheduleRefresh(false, 65),
    )
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'imp_clues', filter: `room_id=eq.${opts.roomId}` },
      () => scheduleRefresh(false, 40),
    )
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'imp_messages', filter: `room_id=eq.${opts.roomId}` },
      () => scheduleRefresh(false, 45),
    )
    .on('broadcast', { event: 'imp_sync' }, payload => {
      if (disposed) return
      const seq = Number((payload?.payload as { eventSeq?: number } | undefined)?.eventSeq ?? 0)
      if (lastAppliedSeq === null || seq > lastAppliedSeq || seq === 0) {
        scheduleRefresh(false, 25)
      }
    })
    .on('presence', { event: 'sync' }, () => {
      if (disposed || !channel) return
      opts.onPresenceChange?.(extractOnlineUserIdsFromPresence(channel.presenceState<{ userId?: string }>()))
    })
    .on('presence', { event: 'join' }, () => {
      if (disposed || !channel) return
      opts.onPresenceChange?.(extractOnlineUserIdsFromPresence(channel.presenceState<{ userId?: string }>()))
    })
    .on('presence', { event: 'leave' }, () => {
      if (disposed || !channel) return
      opts.onPresenceChange?.(extractOnlineUserIdsFromPresence(channel.presenceState<{ userId?: string }>()))
    })

  opts.onStatusChange?.('connecting')
  channel.subscribe(status => {
    if (disposed) return
    if (status === 'SUBSCRIBED') {
      opts.onStatusChange?.('subscribed')
      void channel?.track({ userId: opts.userId, at: Date.now() }).catch(() => undefined)
      void refreshAuthoritative(true)
    } else if (status === 'CHANNEL_ERROR') {
      opts.onStatusChange?.('error')
    } else if (status === 'TIMED_OUT' || status === 'CLOSED') {
      opts.onStatusChange?.('reconnecting')
    }
  })

  const startTicker = () => {
    if (tickTimer || disposed) return
    tickTimer = setInterval(() => {
      if (!isForeground || disposed) return
      void refreshAuthoritative(true)
    }, 3000)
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
      void refreshAuthoritative(true)
    }
  })

  return {
    sendSyncPulse(eventSeq) {
      if (disposed || !channel) return
      void channel
        .send({
          type: 'broadcast',
          event: 'imp_sync',
          payload: { eventSeq: eventSeq ?? 0, ts: Date.now() },
        })
        .catch(() => undefined)
    },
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
        void Promise.resolve(ch.untrack?.()).catch(() => undefined)
        void Promise.resolve(client.removeChannel(ch)).catch(() => undefined)
      }
    },
  }
}
