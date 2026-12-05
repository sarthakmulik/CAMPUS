/**
 * Realtime synchronization controller for Truth or Dare Online Multiplayer.
 *
 * Security & Consistency Rules:
 * - Supabase Broadcast & Presence are treated as untrusted hints/ephemeral UI badges only.
 * - Authoritative game state always comes from `tdGetRoomSnapshot(roomId)`.
 * - Coalesces bursty WAL changes (60ms) + prevents stale out-of-order overwrites via `eventSeq`.
 * - Integrates Capacitor `onAppResume` / `onAppPause` so backgrounded phones pause
 *   heartbeats cleanly and immediately re-hydrate authoritative state upon returning.
 */
import type { RealtimeChannel } from '@supabase/supabase-js'
import { supabase } from '../../../lib/supabase'
import { onAppPause, onAppResume } from '../../../platform/lifecycle'
import { formatTdRpcError, tdGetRoomSnapshot, tdTouchHeartbeat } from './tdApi'
import { shouldAcceptSnapshot, type TdRoomSnapshot } from './tdOnlineTypes'

export type TdRealtimeStatus = 'connecting' | 'subscribed' | 'reconnecting' | 'error'

export function extractOnlineUserIdsFromPresence(
  state: Record<string, Array<{ userId?: string }>>,
): Set<string> {
  const online = new Set<string>()
  for (const entries of Object.values(state)) {
    if (!Array.isArray(entries)) continue
    for (const item of entries) {
      if (typeof item?.userId === 'string' && item.userId.length > 0) {
        online.add(item.userId)
      }
    }
  }
  return online
}

const activeChannels = new Map<string, RealtimeChannel>()

/** Broadcasts a lightweight nudge (`{ eventSeq }`) to peers ahead of WAL replication. */
export function broadcastTdSyncPulse(roomId: string, eventSeq?: number): void {
  if (!supabase || !roomId) return
  const existing = activeChannels.get(roomId)
  if (!existing) return
  void existing
    .send({
      type: 'broadcast',
      event: 'td_sync',
      payload: { eventSeq: eventSeq ?? 0, ts: Date.now() },
    })
    .catch(() => undefined)
}

export type TdRoomSubscriptionCallbacks = {
  roomId: string
  userId: string
  initialEventSeq?: number | null
  onSnapshot: (snapshot: TdRoomSnapshot) => void
  onPresenceChange?: (onlineUserIds: Set<string>) => void
  onStatusChange?: (status: TdRealtimeStatus) => void
  onMembershipLost?: (reason: string) => void
}

/**
 * Attaches an authoritative Postgres WAL + Broadcast + Presence + Heartbeat controller
 * for a single online Truth or Dare room. Returns a single cleanup disposer.
 */
export function subscribeTdRoom(opts: TdRoomSubscriptionCallbacks): () => void {
  if (!supabase || !opts.roomId || !opts.userId) {
    return () => {}
  }

  const client = supabase
  let disposed = false
  let lastAppliedSeq: number | null = opts.initialEventSeq ?? null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let inFlight = false
  let queued = false
  let isForeground = typeof document === 'undefined' ? true : !document.hidden

  const refreshNow = async () => {
    if (disposed) return
    if (inFlight) {
      queued = true
      return
    }
    inFlight = true
    try {
      const snapshot = await tdGetRoomSnapshot(opts.roomId)
      if (disposed) return
      if (shouldAcceptSnapshot(lastAppliedSeq, snapshot)) {
        lastAppliedSeq = snapshot.eventSeq
        opts.onSnapshot(snapshot)
      }
    } catch (err) {
      if (disposed) return
      const msg = formatTdRpcError(err)
      if (/not an active member|not found|kicked|removed/i.test(msg)) {
        opts.onMembershipLost?.(msg)
      }
    } finally {
      inFlight = false
      if (queued && !disposed) {
        queued = false
        void refreshNow()
      }
    }
  }

  const scheduleRefresh = () => {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void refreshNow()
    }, 60)
  }

  const startHeartbeat = () => {
    if (heartbeatTimer || disposed) return
    void tdTouchHeartbeat(opts.roomId)
    heartbeatTimer = setInterval(() => {
      if (!disposed && isForeground) {
        void tdTouchHeartbeat(opts.roomId)
      }
    }, 20_000)
  }

  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  opts.onStatusChange?.('connecting')

  const channel = client
    .channel(`td-room:${opts.roomId}`, {
      config: {
        broadcast: { self: false },
        presence: { key: opts.userId },
      },
    })
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'td_rooms', filter: `id=eq.${opts.roomId}` },
      () => scheduleRefresh(),
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'td_room_players', filter: `room_id=eq.${opts.roomId}` },
      () => scheduleRefresh(),
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'td_rounds', filter: `room_id=eq.${opts.roomId}` },
      () => scheduleRefresh(),
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'td_custom_prompts', filter: `room_id=eq.${opts.roomId}` },
      () => scheduleRefresh(),
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'td_room_invites', filter: `room_id=eq.${opts.roomId}` },
      () => scheduleRefresh(),
    )
    .on('broadcast', { event: 'td_sync' }, payload => {
      const seq = Number((payload?.payload as { eventSeq?: unknown } | undefined)?.eventSeq ?? 0)
      if (lastAppliedSeq === null || seq > lastAppliedSeq || seq === 0) {
        scheduleRefresh()
      }
    })
    .on('presence', { event: 'sync' }, () => {
      if (disposed || !opts.onPresenceChange) return
      const state = channel.presenceState<{ userId?: string }>()
      opts.onPresenceChange(extractOnlineUserIdsFromPresence(state))
    })
    .subscribe(status => {
      if (disposed) return
      if (status === 'SUBSCRIBED') {
        opts.onStatusChange?.('subscribed')
        void channel
          .track({ userId: opts.userId, onlineAt: new Date().toISOString() })
          .catch(() => undefined)
        void refreshNow()
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        opts.onStatusChange?.('error')
      } else if (status === 'CLOSED') {
        opts.onStatusChange?.('reconnecting')
      }
    })

  activeChannels.set(opts.roomId, channel)
  if (isForeground) {
    startHeartbeat()
  }

  const unsubResume = onAppResume(() => {
    isForeground = true
    startHeartbeat()
    void refreshNow()
    void channel
      .track({ userId: opts.userId, onlineAt: new Date().toISOString() })
      .catch(() => undefined)
  })

  const unsubPause = onAppPause(() => {
    isForeground = false
    stopHeartbeat()
  })

  return () => {
    disposed = true
    if (debounceTimer) clearTimeout(debounceTimer)
    stopHeartbeat()
    unsubResume()
    unsubPause()
    if (activeChannels.get(opts.roomId) === channel) {
      activeChannels.delete(opts.roomId)
    }
    void client.removeChannel(channel)
  }
}

/** Subscribes to new incoming `td_room_invites` for the signed-in user. */
export function subscribeTdInvites(userId: string, onChange: () => void): () => void {
  if (!supabase || !userId) return () => {}
  const client = supabase
  const channel = client
    .channel(`td-invites:${userId}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'td_room_invites', filter: `invitee_id=eq.${userId}` },
      () => onChange(),
    )
    .subscribe()
  return () => {
    void client.removeChannel(channel)
  }
}

/**
 * Watches `td_room_invites` rows involving the current user (inviter or invitee)
 * so DM invite cards flip to Expired in real time when a room closes or ends.
 */
export function subscribeChatTdInviteUpdates(userId: string, onChange: () => void): () => void {
  if (!supabase || !userId) return () => {}
  const client = supabase
  const channel = client
    .channel(`td-chat-invites:${userId}`)
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'td_room_invites', filter: `invitee_id=eq.${userId}` },
      () => onChange(),
    )
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'td_room_invites', filter: `inviter_id=eq.${userId}` },
      () => onChange(),
    )
    .subscribe()
  return () => {
    void client.removeChannel(channel)
  }
}
