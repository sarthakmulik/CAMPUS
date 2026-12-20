import {
  type CallParticipantRow,
  type CallRow,
  type DeviceTokenTarget,
  type ServiceDbContext,
  ensureCallLogMessage,
  fanOutCallFcm,
  getServiceDbContext,
  isTerminalCallStatus,
  serviceSelect,
} from '../_shared/callDb.ts'
import { FcmClient } from '../_shared/fcm.ts'
import {
  type AuthVerifier,
  type EnvReader,
  RateLimiter,
  UUID_RE,
  clientRateKey,
  handlePreflight,
  jsonResponse,
  parseEnvInt,
  parseJsonBody,
  verifySupabaseCaller,
} from '../_shared/mediaSecurity.ts'

export type CallSignalAction = 'ring' | 'end_ring' | 'accepted_elsewhere' | 'write_call_log'

export type CallSignalHandlerDeps = {
  env: EnvReader
  verifyAuth?: AuthVerifier
  fetcher?: typeof fetch
  fcmClient?: FcmClient
  nowMs?: () => number
  rateLimiter?: RateLimiter
}

type ProfileSummary = {
  id: string
  username?: string | null
  full_name?: string | null
  avatar_url?: string | null
}

type ConversationSummary = {
  id: string
  kind: string
  title?: string | null
}

async function loadAndroidTargets(
  db: ServiceDbContext,
  userIds: string[],
  excludeDeviceId?: string,
): Promise<DeviceTokenTarget[]> {
  if (userIds.length === 0) return []
  const inClause = userIds.map((u) => encodeURIComponent(u)).join(',')
  const res = await serviceSelect<DeviceTokenTarget>(
    db,
    `device_tokens?select=id,user_id,token,platform,device_id,supports_calls,notification_permission_status&user_id=in.(${inClause})&platform=eq.android&supports_calls=eq.true&order=last_active_at.desc`,
  )
  if (!res.ok) return []
  return res.data.filter((d) => !(excludeDeviceId && d.device_id && d.device_id === excludeDeviceId))
}

// Device loading helper remains local to call-signal; FCM fan-out uses shared fanOutCallFcm

export function createCallSignalHandler(deps: CallSignalHandlerDeps) {
  const verifyAuth = deps.verifyAuth ?? verifySupabaseCaller
  const fetcher = deps.fetcher ?? fetch
  const fcm = deps.fcmClient ?? new FcmClient(deps.env)
  const nowMs = deps.nowMs ?? (() => Date.now())
  const rateLimiter = deps.rateLimiter ?? new RateLimiter()
  const maxReqs = parseEnvInt(deps.env, 'CALL_SIGNAL_RATE_LIMIT', 60)

  return async function handleCallSignal(req: Request): Promise<Response> {
    const preflight = handlePreflight(req, deps.env)
    if (preflight) return preflight

    if (req.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' }, deps.env)
    }

    const caller = await verifyAuth(req, deps.env)
    if (!caller) {
      return jsonResponse(401, { error: 'Authentication required' }, deps.env)
    }

    const rateKey = clientRateKey(req, `call-sig:${caller.id}`)
    if (!rateLimiter.allow(rateKey, maxReqs, 60_000, nowMs())) {
      return jsonResponse(
        429,
        { error: 'Too many signaling requests. Slow down.' },
        deps.env,
        { 'Retry-After': '10' },
      )
    }

    const body = await parseJsonBody(req)
    if (!body) {
      return jsonResponse(400, { error: 'Invalid JSON request body' }, deps.env)
    }

    const action = typeof body.action === 'string' ? body.action.trim() as CallSignalAction : ''
    const callId = typeof body.call_id === 'string' ? body.call_id.trim().toLowerCase() : ''
    const deviceId = typeof body.device_id === 'string' ? body.device_id.trim() : ''

    if (!['ring', 'end_ring', 'accepted_elsewhere', 'write_call_log'].includes(action)) {
      return jsonResponse(400, { error: 'Unsupported call signal action' }, deps.env)
    }
    if (!UUID_RE.test(callId)) {
      return jsonResponse(400, { error: 'Valid call_id is required' }, deps.env)
    }

    const db = getServiceDbContext(deps.env, fetcher)
    if (!db) {
      return jsonResponse(503, { error: 'Calling backend configuration incomplete' }, deps.env)
    }

    const callQuery = await serviceSelect<CallRow>(
      db,
      `campus_calls?select=id,conversation_id,call_type,initiator_id,room_name,status,state_version,max_participants,created_at,connected_at,ended_at,expires_at,end_reason&id=eq.${callId}&limit=1`,
    )
    if (!callQuery.ok) {
      return jsonResponse(502, { error: 'Unable to load call session' }, deps.env)
    }
    const call = callQuery.data[0]
    if (!call) {
      return jsonResponse(404, { error: 'Call not found' }, deps.env)
    }

    const partQuery = await serviceSelect<CallParticipantRow>(
      db,
      `campus_call_participants?select=id,call_id,user_id,device_id,participant_identity,participant_role,invitation_status,left_at&call_id=eq.${callId}`,
    )
    if (!partQuery.ok) {
      return jsonResponse(502, { error: 'Unable to load call participants' }, deps.env)
    }
    const participants = partQuery.data
    const callerParticipant = participants.find((p) => p.user_id === caller.id)
    if (!callerParticipant && call.initiator_id !== caller.id) {
      return jsonResponse(403, { error: 'Not authorized for this call' }, deps.env)
    }

    if (action === 'ring') {
      if (isTerminalCallStatus(call.status)) {
        return jsonResponse(200, { sent: 0, skipped: 'call_terminal', status: call.status }, deps.env)
      }
      const expiresMs = Date.parse(call.expires_at)
      if (Number.isFinite(expiresMs) && expiresMs <= nowMs()) {
        return jsonResponse(200, { sent: 0, skipped: 'call_expired' }, deps.env)
      }
      if (call.initiator_id !== caller.id && callerParticipant?.invitation_status !== 'accepted') {
        return jsonResponse(403, { error: 'Only the caller or an active participant can ring members' }, deps.env)
      }

      const recipientIds = participants
        .filter((p) => p.user_id !== caller.id && ['invited', 'ringing'].includes(p.invitation_status) && !p.left_at)
        .map((p) => p.user_id)

      const [callerProfileRes, convRes, targets] = await Promise.all([
        serviceSelect<ProfileSummary>(
          db,
          `profiles?select=id,username,full_name,avatar_url&id=eq.${call.initiator_id}&limit=1`,
        ),
        call.call_type === 'group'
          ? serviceSelect<ConversationSummary>(
              db,
              `conversations?select=id,kind,title&id=eq.${call.conversation_id}&limit=1`,
            )
          : Promise.resolve({ ok: true, status: 200, data: [] as ConversationSummary[] }),
        loadAndroidTargets(db, recipientIds, deviceId),
      ])

      const callerProfile = callerProfileRes.data[0]
      const callerName = (callerProfile?.full_name || callerProfile?.username || 'Campus Student').slice(0, 80)
      const groupTitle = (convRes.data[0]?.title || '').slice(0, 80)

      const delivery = await fanOutCallFcm({
        db,
        fcm,
        targets,
        androidTtlSeconds: 40,
        collapseKey: `call_${call.id}`,
        data: {
          type: 'incoming_call',
          call_id: call.id,
          conversation_id: call.conversation_id,
          call_type: call.call_type,
          room: call.room_name,
          state_version: String(call.state_version),
          caller_id: call.initiator_id,
          caller_name: callerName,
          caller_avatar: callerProfile?.avatar_url ?? '',
          group_title: groupTitle,
          expires_at: call.expires_at,
          sent_at: new Date(nowMs()).toISOString(),
        },
      })

      return jsonResponse(200, { action, call_id: call.id, targets: targets.length, ...delivery }, deps.env)
    }

    if (action === 'end_ring') {
      const targetUserIds = Array.from(
        new Set(participants.map((p) => p.user_id)),
      )
      const targets = await loadAndroidTargets(db, targetUserIds, deviceId)
      const delivery = await fanOutCallFcm({
        db,
        fcm,
        targets,
        androidTtlSeconds: 30,
        collapseKey: `call_${call.id}`,
        data: {
          type: 'call_ended',
          call_id: call.id,
          conversation_id: call.conversation_id,
          status: call.status,
          state_version: String(call.state_version),
          end_reason: call.end_reason ?? '',
          sent_at: new Date(nowMs()).toISOString(),
        },
      })

      const callLog = isTerminalCallStatus(call.status)
        ? await ensureCallLogMessage(db, call)
        : { inserted: false, skippedReason: 'call_not_terminal' }

      return jsonResponse(
        200,
        { action, call_id: call.id, targets: targets.length, call_log: callLog, ...delivery },
        deps.env,
      )
    }

    if (action === 'accepted_elsewhere') {
      if (callerParticipant?.invitation_status !== 'accepted') {
        return jsonResponse(403, { error: 'Participant has not accepted this call' }, deps.env)
      }
      const winnerDevice = deviceId || callerParticipant.device_id || ''
      const targets = await loadAndroidTargets(db, [caller.id], winnerDevice)
      const delivery = await fanOutCallFcm({
        db,
        fcm,
        targets,
        androidTtlSeconds: 20,
        collapseKey: `call_${call.id}`,
        data: {
          type: 'call_accepted_elsewhere',
          call_id: call.id,
          accepted_device_id: winnerDevice,
          state_version: String(call.state_version),
          sent_at: new Date(nowMs()).toISOString(),
        },
      })
      return jsonResponse(200, { action, call_id: call.id, targets: targets.length, ...delivery }, deps.env)
    }

    // action === 'write_call_log'
    const callLog = await ensureCallLogMessage(db, call)
    return jsonResponse(200, { action, call_id: call.id, call_log: callLog }, deps.env)
  }
}
