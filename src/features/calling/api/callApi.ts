import { supabase, supabaseAnonKey, supabaseUrl } from '../../../lib/supabase'
import {
  type CallMediaStatus,
  type CallParticipantRecord,
  type CallProfileSummary,
  type CallSnapshot,
  type CampusCallRecord,
  type LiveKitTokenPayload,
  isTerminalCallStatus,
} from '../types'

function assertSupabase() {
  if (!supabase) throw new Error('CAMPUS calling backend is unavailable.')
  return supabase
}

async function getCallerSessionHeaders(): Promise<Record<string, string>> {
  const client = assertSupabase()
  const { data } = await client.auth.getSession()
  const jwt = data.session?.access_token
  if (!jwt) throw new Error('Sign in before placing or joining calls.')
  return {
    'Content-Type': 'application/json',
    apikey: supabaseAnonKey,
    Authorization: `Bearer ${jwt}`,
  }
}

export async function upsertCallDeviceStatus(params: {
  deviceId: string
  platform: 'android' | 'ios'
  token?: string | null
  permissionStatus?: 'granted' | 'denied' | 'prompt' | 'unknown'
  appVersionCode?: number | null
  userAgent?: string | null
  supportsCalls?: boolean
}): Promise<string | null> {
  if (!supabase) return null
  const { data, error } = await supabase.rpc('upsert_call_device_status', {
    p_device_id: params.deviceId,
    p_platform: params.platform,
    p_token: params.token ?? null,
    p_permission_status: params.permissionStatus ?? 'unknown',
    p_app_version_code: params.appVersionCode ?? null,
    p_user_agent: params.userAgent ?? null,
    p_supports_calls: params.supportsCalls ?? true,
  })
  if (error) throw new Error(error.message)
  return data ? String(data) : null
}

export async function rpcInitiateCall(params: {
  conversationId: string
  deviceId?: string | null
  cameraEnabled?: boolean
  clientRequestId?: string | null
}): Promise<{
  outcome: 'created' | 'idempotent_replay' | 'already_active_caller' | 'glare_incoming_exists' | 'existing_group_call' | 'busy'
  call: CampusCallRecord
}> {
  const client = assertSupabase()
  const { data, error } = await client.rpc('rpc_initiate_call', {
    p_conversation_id: params.conversationId,
    p_device_id: params.deviceId ?? null,
    p_camera_enabled: params.cameraEnabled ?? true,
    p_client_request_id: params.clientRequestId ?? null,
  })
  if (error) throw new Error(error.message)
  return data as {
    outcome: 'created' | 'idempotent_replay' | 'already_active_caller' | 'glare_incoming_exists' | 'existing_group_call' | 'busy'
    call: CampusCallRecord
  }
}

export async function rpcMarkRinging(params: {
  callId: string
  deviceId?: string | null
  clientEventId?: string | null
}): Promise<{ updated: boolean; call: CampusCallRecord }> {
  const client = assertSupabase()
  const { data, error } = await client.rpc('rpc_mark_ringing', {
    p_call_id: params.callId,
    p_device_id: params.deviceId ?? null,
    p_client_event_id: params.clientEventId ?? null,
  })
  if (error) throw new Error(error.message)
  return data as { updated: boolean; call: CampusCallRecord }
}

export async function rpcAcceptCall(params: {
  callId: string
  deviceId?: string | null
  cameraEnabled?: boolean
  clientEventId?: string | null
}): Promise<{
  accepted: boolean
  idempotent?: boolean
  reason?: string
  call: CampusCallRecord
  participant?: CallParticipantRecord
}> {
  const client = assertSupabase()
  const { data, error } = await client.rpc('rpc_accept_call', {
    p_call_id: params.callId,
    p_device_id: params.deviceId ?? null,
    p_camera_enabled: params.cameraEnabled ?? true,
    p_client_event_id: params.clientEventId ?? null,
  })
  if (error) throw new Error(error.message)
  return data as {
    accepted: boolean
    idempotent?: boolean
    reason?: string
    call: CampusCallRecord
    participant?: CallParticipantRecord
  }
}

export async function rpcDeclineCall(params: {
  callId: string
  reason?: string
  clientEventId?: string | null
}): Promise<{ declined: boolean; reason?: string; call: CampusCallRecord }> {
  const client = assertSupabase()
  const { data, error } = await client.rpc('rpc_decline_call', {
    p_call_id: params.callId,
    p_reason: params.reason ?? 'declined',
    p_client_event_id: params.clientEventId ?? null,
  })
  if (error) throw new Error(error.message)
  return data as { declined: boolean; reason?: string; call: CampusCallRecord }
}

export async function rpcCancelCall(params: {
  callId: string
  clientEventId?: string | null
}): Promise<{ cancelled: boolean; reason?: string; call: CampusCallRecord }> {
  const client = assertSupabase()
  const { data, error } = await client.rpc('rpc_cancel_call', {
    p_call_id: params.callId,
    p_client_event_id: params.clientEventId ?? null,
  })
  if (error) throw new Error(error.message)
  return data as { cancelled: boolean; reason?: string; call: CampusCallRecord }
}

export async function rpcJoinGroupCall(params: {
  conversationId: string
  deviceId?: string | null
  cameraEnabled?: boolean
  clientEventId?: string | null
}): Promise<{
  outcome: string
  call: CampusCallRecord
  participant?: CallParticipantRecord
}> {
  const client = assertSupabase()
  const { data, error } = await client.rpc('rpc_join_group_call', {
    p_conversation_id: params.conversationId,
    p_device_id: params.deviceId ?? null,
    p_camera_enabled: params.cameraEnabled ?? true,
    p_client_event_id: params.clientEventId ?? null,
  })
  if (error) throw new Error(error.message)
  return data as {
    outcome: string
    call: CampusCallRecord
    participant?: CallParticipantRecord
  }
}

export async function rpcLeaveCall(params: {
  callId: string
  clientEventId?: string | null
}): Promise<{ left: boolean; call: CampusCallRecord }> {
  const client = assertSupabase()
  const { data, error } = await client.rpc('rpc_leave_call', {
    p_call_id: params.callId,
    p_client_event_id: params.clientEventId ?? null,
  })
  if (error) throw new Error(error.message)
  return data as { left: boolean; call: CampusCallRecord }
}

export async function rpcEndCall(params: {
  callId: string
  reason?: string
  clientEventId?: string | null
}): Promise<{ ended: boolean; idempotent?: boolean; call: CampusCallRecord }> {
  const client = assertSupabase()
  const { data, error } = await client.rpc('rpc_end_call', {
    p_call_id: params.callId,
    p_reason: params.reason ?? 'ended',
    p_client_event_id: params.clientEventId ?? null,
  })
  if (error) throw new Error(error.message)
  return data as { ended: boolean; idempotent?: boolean; call: CampusCallRecord }
}

export async function rpcRemoveCallParticipant(params: {
  callId: string
  targetUserId: string
  clientEventId?: string | null
}): Promise<{ removed: boolean; call: CampusCallRecord; participant: CallParticipantRecord }> {
  const client = assertSupabase()
  const { data, error } = await client.rpc('rpc_remove_call_participant', {
    p_call_id: params.callId,
    p_target_user_id: params.targetUserId,
    p_client_event_id: params.clientEventId ?? null,
  })
  if (error) throw new Error(error.message)
  return data as { removed: boolean; call: CampusCallRecord; participant: CallParticipantRecord }
}

export async function rpcSyncParticipantState(params: {
  callId: string
  isMuted?: boolean | null
  isCameraEnabled?: boolean | null
  mediaStatus?: CallMediaStatus | null
}): Promise<{ synced: boolean; state_version?: number; call?: CampusCallRecord; participant?: CallParticipantRecord }> {
  const client = assertSupabase()
  const { data, error } = await client.rpc('rpc_sync_participant_state', {
    p_call_id: params.callId,
    p_is_muted: params.isMuted ?? null,
    p_is_camera_enabled: params.isCameraEnabled ?? null,
    p_media_status: params.mediaStatus ?? null,
  })
  if (error) throw new Error(error.message)
  return data as { synced: boolean; state_version?: number; call?: CampusCallRecord; participant?: CallParticipantRecord }
}

export async function fetchCallSnapshot(callId: string): Promise<CallSnapshot | null> {
  const client = assertSupabase()
  const { data: callRow, error: callErr } = await client
    .from('campus_calls')
    .select('*')
    .eq('id', callId)
    .maybeSingle()

  if (callErr || !callRow) return null
  const call = callRow as CampusCallRecord

  const { data: partRows } = await client
    .from('campus_call_participants')
    .select('*')
    .eq('call_id', callId)
    .order('created_at', { ascending: true })

  const participants = (partRows ?? []) as CallParticipantRecord[]
  const userIds = Array.from(new Set(participants.map((p) => p.user_id)))

  const profileMap = new Map<string, CallProfileSummary>()
  if (userIds.length > 0) {
    const { data: profRows } = await client
      .from('profiles')
      .select('id, username, full_name, avatar_url')
      .in('id', userIds)
    for (const row of (profRows ?? []) as CallProfileSummary[]) {
      profileMap.set(row.id, row)
    }
  }

  let conversationTitle: string | null = null
  if (call.call_type === 'group') {
    const { data: convRow } = await client
      .from('conversations')
      .select('title')
      .eq('id', call.conversation_id)
      .maybeSingle()
    conversationTitle = (convRow as { title?: string | null } | null)?.title ?? null
  }

  return {
    call,
    participants: participants.map((p) => ({
      ...p,
      profile: profileMap.get(p.user_id) ?? null,
    })),
    conversationTitle,
  }
}

export async function fetchLatestActiveCallForUser(userId: string): Promise<CallSnapshot | null> {
  const client = assertSupabase()
  const { data: partRows } = await client
    .from('campus_call_participants')
    .select('call_id, invitation_status, left_at, created_at')
    .eq('user_id', userId)
    .in('invitation_status', ['invited', 'ringing', 'accepted'])
    .is('left_at', null)
    .order('created_at', { ascending: false })
    .limit(5)

  for (const row of (partRows ?? []) as Array<{ call_id: string }>) {
    const snap = await fetchCallSnapshot(row.call_id)
    if (!snap) continue
    if (!isTerminalCallStatus(snap.call.status) && Date.parse(snap.call.expires_at) > Date.now()) {
      return snap
    }
  }
  return null
}

export async function fetchActiveCallForConversation(conversationId: string): Promise<CallSnapshot | null> {
  if (!supabase || !conversationId) return null
  const { data: rows } = await supabase
    .from('campus_calls')
    .select('id, status, expires_at')
    .eq('conversation_id', conversationId)
    .in('status', ['initiated', 'ringing', 'accepted', 'connecting_media', 'connected', 'reconnecting'])
    .order('created_at', { ascending: false })
    .limit(1)

  const row = (rows ?? [])[0] as { id?: string; expires_at?: string } | undefined
  if (!row?.id || (row.expires_at && Date.parse(row.expires_at) <= Date.now())) return null
  return fetchCallSnapshot(row.id)
}

export async function requestLiveKitToken(params: {
  callId: string
  deviceId: string
}): Promise<LiveKitTokenPayload> {
  const base = supabaseUrl.replace(/\/+$/, '')
  if (!base) throw new Error('Supabase URL is missing.')
  const headers = await getCallerSessionHeaders()
  const res = await fetch(`${base}/functions/v1/livekit-token`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      call_id: params.callId,
      device_id: params.deviceId,
    }),
  })
  const json = (await res.json().catch(() => null)) as LiveKitTokenPayload & { error?: string } | null
  if (!res.ok || !json?.token || !json?.url) {
    throw new Error(json?.error || `Failed to obtain call media token (${res.status})`)
  }
  return json
}

export async function sendCallSignal(params: {
  action: 'ring' | 'end_ring' | 'accepted_elsewhere' | 'write_call_log'
  callId: string
  deviceId?: string | null
}): Promise<void> {
  const base = supabaseUrl.replace(/\/+$/, '')
  if (!base) return
  const headers = await getCallerSessionHeaders()
  await fetch(`${base}/functions/v1/call-signal`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: params.action,
      call_id: params.callId,
      device_id: params.deviceId ?? undefined,
    }),
  }).catch(() => undefined)
}

export async function submitCallTelemetry(params: {
  callId: string
  userId: string
  deviceId?: string | null
  platform?: string
  avgRttMs?: number | null
  packetLossPct?: number | null
  avgBitrateKbps?: number | null
  reconnectCount?: number
  disconnectReason?: string | null
}): Promise<void> {
  if (!supabase) return
  await supabase.from('campus_call_telemetry').insert({
    call_id: params.callId,
    user_id: params.userId,
    device_id: params.deviceId ?? null,
    platform: params.platform ?? 'web',
    avg_rtt_ms: params.avgRttMs ?? null,
    packet_loss_pct: params.packetLossPct ?? null,
    avg_bitrate_kbps: params.avgBitrateKbps ?? null,
    reconnect_count: params.reconnectCount ?? 0,
    disconnect_reason: params.disconnectReason ?? null,
  })
}
