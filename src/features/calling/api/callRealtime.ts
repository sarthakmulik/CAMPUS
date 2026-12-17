import type { RealtimeChannel } from '@supabase/supabase-js'
import { supabase } from '../../../lib/supabase'
import { onAppPause, onAppResume } from '../../../platform/lifecycle'
import type { CallSnapshot } from '../types'
import { isTerminalCallStatus } from '../types'
import { fetchCallSnapshot, fetchLatestActiveCallForUser } from './callApi'

export type CallRealtimeTransport = {
  refreshNow: () => Promise<void>
  dispose: () => void
}

export type CallSessionSubscriptionOptions = {
  callId: string
  initialVersion?: number
  onSnapshot: (snapshot: CallSnapshot) => void
  onChannelStatus?: (status: 'SUBSCRIBED' | 'CHANNEL_ERROR' | 'TIMED_OUT' | 'CLOSED' | string) => void
  realtimeClient?: NonNullable<typeof supabase>
  fetchSnapshotFn?: (callId: string) => Promise<CallSnapshot | null>
  subscribeResumeFn?: (cb: () => void) => () => void
  subscribePauseFn?: (cb: () => void) => () => void
}

export function shouldApplyCallSnapshot(
  currentCallId: string | null,
  currentVersion: number,
  incoming: CallSnapshot,
): boolean {
  if (!currentCallId || currentCallId !== incoming.call.id) return true
  if (incoming.call.state_version > currentVersion) return true
  if (incoming.call.state_version === currentVersion && isTerminalCallStatus(incoming.call.status)) return true
  return false
}

/**
 * Authoritative session listener for an active/ringing call.
 * Combines `postgres_changes` on `campus_calls` & `campus_call_participants`
 * with mobile WebView resume reconciliation so background drops never leave
 * stale UI or zombie ringing states.
 */
export function subscribeCallSession(opts: CallSessionSubscriptionOptions): CallRealtimeTransport {
  const client = opts.realtimeClient ?? supabase
  if (!client || !opts.callId) {
    return { refreshNow: async () => {}, dispose: () => {} }
  }

  const fetchSnap = opts.fetchSnapshotFn ?? fetchCallSnapshot
  const subResume = opts.subscribeResumeFn ?? onAppResume
  const subPause = opts.subscribePauseFn ?? onAppPause

  let disposed = false
  let inFlight = false
  let pendingRefresh = false
  let lastVersion = opts.initialVersion ?? 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let channel: RealtimeChannel | null = null

  const refreshAuthoritative = async () => {
    if (disposed) return
    if (inFlight) {
      pendingRefresh = true
      return
    }
    inFlight = true
    try {
      const snap = await fetchSnap(opts.callId)
      if (!disposed && snap && shouldApplyCallSnapshot(opts.callId, lastVersion, snap)) {
        lastVersion = Math.max(lastVersion, snap.call.state_version)
        opts.onSnapshot(snap)
      }
    } catch {
      // Non-fatal: periodic/resume sync retries cleanly
    } finally {
      inFlight = false
      if (pendingRefresh && !disposed) {
        pendingRefresh = false
        void refreshAuthoritative()
      }
    }
  }

  const scheduleRefresh = () => {
    if (disposed || debounceTimer) return
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void refreshAuthoritative()
    }, 35)
  }

  channel = client
    .channel(`campus-call:${opts.callId}:${Date.now().toString(36)}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'campus_calls',
        filter: `id=eq.${opts.callId}`,
      },
      () => scheduleRefresh(),
    )
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'campus_call_participants',
        filter: `call_id=eq.${opts.callId}`,
      },
      () => scheduleRefresh(),
    )
    .subscribe((status) => {
      if (disposed) return
      opts.onChannelStatus?.(status)
      if (status === 'SUBSCRIBED') {
        void refreshAuthoritative()
      }
    })

  const unsubResume = subResume(() => {
    if (!disposed) void refreshAuthoritative()
  })
  const unsubPause = subPause(() => {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
  })

  return {
    refreshNow: refreshAuthoritative,
    dispose: () => {
      disposed = true
      if (debounceTimer) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      unsubResume()
      unsubPause()
      if (channel) {
        void client.removeChannel(channel)
        channel = null
      }
    },
  }
}

export type IncomingCallsSubscriptionOptions = {
  userId: string
  onIncomingOrActiveCall: (snapshot: CallSnapshot) => void
  onCallNoLongerPending?: (callId: string) => void
  realtimeClient?: NonNullable<typeof supabase>
  fetchSnapshotFn?: (callId: string) => Promise<CallSnapshot | null>
  fetchLatestActiveFn?: (userId: string) => Promise<CallSnapshot | null>
  subscribeResumeFn?: (cb: () => void) => () => void
}

/**
 * Global authenticated user listener mounted at app root (`CAMPUSApp`),
 * ensuring incoming calls ring on ANY tab (Home, Reels, Profile, Communities, Games)
 * and recover cleanly after foreground resume.
 */
export function subscribeIncomingCalls(opts: IncomingCallsSubscriptionOptions): CallRealtimeTransport {
  const client = opts.realtimeClient ?? supabase
  if (!client || !opts.userId) {
    return { refreshNow: async () => {}, dispose: () => {} }
  }

  const fetchSnap = opts.fetchSnapshotFn ?? fetchCallSnapshot
  const fetchLatest = opts.fetchLatestActiveFn ?? fetchLatestActiveCallForUser
  const subResume = opts.subscribeResumeFn ?? onAppResume

  let disposed = false
  let channel: RealtimeChannel | null = null

  const syncLatest = async () => {
    if (disposed) return
    try {
      const active = await fetchLatest(opts.userId)
      if (!disposed && active) {
        opts.onIncomingOrActiveCall(active)
      }
    } catch {
      // Non-fatal
    }
  }

  const handleParticipantChange = async (payload: {
    new?: { call_id?: string; invitation_status?: string; left_at?: string | null }
  }) => {
    if (disposed) return
    const row = payload?.new
    if (!row?.call_id) return
    if (row.left_at || (row.invitation_status && !['invited', 'ringing', 'accepted'].includes(row.invitation_status))) {
      opts.onCallNoLongerPending?.(row.call_id)
      return
    }
    const snap = await fetchSnap(row.call_id)
    if (!disposed && snap && !isTerminalCallStatus(snap.call.status)) {
      opts.onIncomingOrActiveCall(snap)
    }
  }

  channel = client
    .channel(`campus-call-inbox:${opts.userId}:${Date.now().toString(36)}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'campus_call_participants',
        filter: `user_id=eq.${opts.userId}`,
      },
      (payload) => {
        void handleParticipantChange(payload as { new?: { call_id?: string; invitation_status?: string; left_at?: string | null } })
      },
    )
    .subscribe((status) => {
      if (!disposed && status === 'SUBSCRIBED') {
        void syncLatest()
      }
    })

  const unsubResume = subResume(() => {
    if (!disposed) void syncLatest()
  })

  return {
    refreshNow: syncLatest,
    dispose: () => {
      disposed = true
      unsubResume()
      if (channel) {
        void client.removeChannel(channel)
        channel = null
      }
    },
  }
}
