import type { FcmClient } from './fcm.ts'
import type { EnvReader } from './mediaSecurity.ts'

export type CallRow = {
  id: string
  conversation_id: string
  call_type: 'direct' | 'group'
  initiator_id: string
  room_name: string
  status: string
  state_version: number
  max_participants: number
  policy?: Record<string, unknown> | null
  created_at: string
  ringing_started_at?: string | null
  accepted_at?: string | null
  connected_at?: string | null
  ended_at?: string | null
  expires_at: string
  ended_by?: string | null
  end_reason?: string | null
  metadata?: Record<string, unknown> | null
}

export type CallParticipantRow = {
  id: string
  call_id: string
  user_id: string
  device_id?: string | null
  participant_identity: string
  participant_role: string
  invitation_status: string
  media_connection_status: string
  joined_at?: string | null
  left_at?: string | null
  is_muted: boolean
  is_camera_enabled: boolean
}

export type DeviceTokenTarget = {
  id: string
  user_id: string
  token: string
  platform: string
  device_id?: string | null
  supports_calls?: boolean | null
  notification_permission_status?: string | null
}

export const TERMINAL_CALL_STATUSES = new Set([
  'ended',
  'declined',
  'cancelled',
  'no_answer',
  'busy',
  'failed',
  'expired',
  'unavailable',
])

export function isTerminalCallStatus(status: string | null | undefined): boolean {
  return Boolean(status && TERMINAL_CALL_STATUSES.has(status))
}

export type ServiceDbContext = {
  supabaseUrl: string
  serviceKey: string
  fetcher: typeof fetch
}

export function getServiceDbContext(
  env: EnvReader,
  fetcher: typeof fetch = fetch,
): ServiceDbContext | null {
  const supabaseUrl = (env('SUPABASE_URL') ?? '').replace(/\/+$/, '')
  const serviceKey = (env('SUPABASE_SERVICE_ROLE_KEY') ?? '').trim()
  if (!supabaseUrl || !serviceKey) return null
  return { supabaseUrl, serviceKey, fetcher }
}

function serviceHeaders(db: ServiceDbContext, extra?: Record<string, string>): Record<string, string> {
  return {
    apikey: db.serviceKey,
    Authorization: `Bearer ${db.serviceKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...extra,
  }
}

export async function serviceSelect<T>(
  db: ServiceDbContext,
  pathAndQuery: string,
): Promise<{ ok: boolean; status: number; data: T[] }> {
  const res = await db.fetcher(`${db.supabaseUrl}/rest/v1/${pathAndQuery}`, {
    method: 'GET',
    headers: serviceHeaders(db),
  })
  if (!res.ok) return { ok: false, status: res.status, data: [] }
  const data = (await res.json().catch(() => [])) as T[]
  return { ok: true, status: res.status, data: Array.isArray(data) ? data : [] }
}

export async function servicePatch(
  db: ServiceDbContext,
  pathAndQuery: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const res = await db.fetcher(`${db.supabaseUrl}/rest/v1/${pathAndQuery}`, {
    method: 'PATCH',
    headers: serviceHeaders(db, { Prefer: 'return=minimal' }),
    body: JSON.stringify(payload),
  })
  return res.ok
}

export async function serviceInsert(
  db: ServiceDbContext,
  table: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const res = await db.fetcher(`${db.supabaseUrl}/rest/v1/${table}`, {
    method: 'POST',
    headers: serviceHeaders(db, { Prefer: 'return=minimal' }),
    body: JSON.stringify(payload),
  })
  return res.ok
}

export async function serviceDelete(
  db: ServiceDbContext,
  pathAndQuery: string,
): Promise<boolean> {
  const res = await db.fetcher(`${db.supabaseUrl}/rest/v1/${pathAndQuery}`, {
    method: 'DELETE',
    headers: serviceHeaders(db, { Prefer: 'return=minimal' }),
  })
  return res.ok
}

export async function serviceRpc<T>(
  db: ServiceDbContext,
  fnName: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const res = await db.fetcher(`${db.supabaseUrl}/rest/v1/rpc/${fnName}`, {
    method: 'POST',
    headers: serviceHeaders(db),
    body: JSON.stringify(args),
  })
  const data = (await res.json().catch(() => null)) as T | null
  return { ok: res.ok, status: res.status, data }
}

export function formatCallDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const hrs = Math.floor(s / 3600)
  const mins = Math.floor((s % 3600) / 60)
  const secs = s % 60
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function formatCallLogSummary(call: CallRow): string {
  const label = call.call_type === 'group' ? 'Group video call' : 'Video call'
  if (call.status === 'ended' && call.connected_at) {
    const startMs = Date.parse(call.connected_at)
    const endMs = call.ended_at ? Date.parse(call.ended_at) : Date.now()
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      const secs = Math.floor((endMs - startMs) / 1000)
      return `${label} · ${formatCallDuration(secs)}`
    }
    return `${label} ended`
  }
  if (call.status === 'declined') return `${label} declined`
  if (call.status === 'cancelled') return `${label} cancelled`
  if (call.status === 'busy') return `${label} · busy`
  if (call.status === 'no_answer' || call.status === 'expired') return `Missed ${label.toLowerCase()}`
  if (call.status === 'failed' || call.status === 'unavailable') return `${label} unavailable`
  return `${label} ended`
}

/**
 * Inserts one timeline `'call_log'` entry in `public.chat_messages` for a
 * terminal call, idempotently avoiding duplicates across Webhook / Hangup / Poll.
 */
export async function ensureCallLogMessage(
  db: ServiceDbContext,
  call: CallRow,
): Promise<{ inserted: boolean; skippedReason?: string }> {
  if (!isTerminalCallStatus(call.status)) {
    return { inserted: false, skippedReason: 'call_not_terminal' }
  }
  // busy records are synthetic rejected attempts on 1:1 calls where the caller's UX already shows "In another call"
  if (call.status === 'busy') {
    return { inserted: false, skippedReason: 'busy_skipped' }
  }

  const existing = await serviceSelect<{ id: string }>(
    db,
    `chat_messages?select=id&shared_kind=eq.call_log&shared_id=eq.${encodeURIComponent(call.id)}&limit=1`,
  )
  if (!existing.ok) {
    return { inserted: false, skippedReason: 'lookup_failed' }
  }
  if (existing.data.length > 0) {
    return { inserted: false, skippedReason: 'already_logged' }
  }

  const ok = await serviceInsert(db, 'chat_messages', {
    conversation_id: call.conversation_id,
    sender_id: call.initiator_id,
    body: formatCallLogSummary(call),
    shared_kind: 'call_log',
    shared_id: call.id,
  })
  return ok ? { inserted: true } : { inserted: false, skippedReason: 'insert_failed' }
}

/**
 * Fans out high-priority FCM data messages to Android device targets and deletes
 * any dead/unregistered tokens cleanly. Shared by `call-signal` & `livekit-webhook`.
 */
export async function fanOutCallFcm(params: {
  db: ServiceDbContext
  fcm: FcmClient
  targets: DeviceTokenTarget[]
  data: Record<string, string>
  androidTtlSeconds: number
  collapseKey: string
}): Promise<{ sent: number; failed: number; staleCleaned: number; configured: boolean }> {
  let sent = 0
  let failed = 0
  const staleTokens: string[] = []

  if (!params.fcm.isConfigured() || params.targets.length === 0) {
    return { sent, failed, staleCleaned: 0, configured: params.fcm.isConfigured() }
  }

  for (const target of params.targets) {
    const outcome = await params.fcm.sendDataMessage({
      token: target.token,
      data: params.data,
      androidTtlSeconds: params.androidTtlSeconds,
      collapseKey: params.collapseKey,
      fetcher: params.db.fetcher,
    })
    if (outcome === 'ok') sent += 1
    else if (outcome === 'stale') staleTokens.push(target.token)
    else failed += 1
  }

  for (const token of staleTokens) {
    await serviceDelete(params.db, `device_tokens?token=eq.${encodeURIComponent(token)}`)
  }

  return {
    sent,
    failed,
    staleCleaned: staleTokens.length,
    configured: true,
  }
}
