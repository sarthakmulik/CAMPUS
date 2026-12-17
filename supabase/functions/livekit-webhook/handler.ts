import {
  type CallParticipantRow,
  type CallRow,
  type DeviceTokenTarget,
  ensureCallLogMessage,
  fanOutCallFcm,
  getServiceDbContext,
  isTerminalCallStatus,
  serviceRpc,
  serviceSelect,
} from '../_shared/callDb.ts'
import { FcmClient } from '../_shared/fcm.ts'
import { verifyLiveKitWebhook } from '../_shared/livekitJwt.ts'
import {
  type EnvReader,
  handlePreflight,
  jsonResponse,
} from '../_shared/mediaSecurity.ts'

export type LiveKitWebhookHandlerDeps = {
  env: EnvReader
  fetcher?: typeof fetch
  fcmClient?: FcmClient
  nowMs?: () => number
}

type LiveKitWebhookPayload = {
  id?: string
  event?: string
  createdAt?: number | string
  room?: {
    name?: string
    sid?: string
  }
  participant?: {
    identity?: string
    sid?: string
  }
}

type ReconcileResult = {
  applied?: boolean
  reason?: string
  call_id?: string
  state_version?: number
}

const SUPPORTED_WEBHOOK_EVENTS = new Set([
  'participant_joined',
  'participant_left',
  'participant_connection_aborted',
  'room_finished',
])

export function createLiveKitWebhookHandler(deps: LiveKitWebhookHandlerDeps) {
  const fetcher = deps.fetcher ?? fetch
  const fcm = deps.fcmClient ?? new FcmClient(deps.env)
  const nowMs = deps.nowMs ?? (() => Date.now())

  return async function handleLiveKitWebhook(req: Request): Promise<Response> {
    const preflight = handlePreflight(req, deps.env)
    if (preflight) return preflight

    if (req.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' }, deps.env)
    }

    const apiKey = (deps.env('LIVEKIT_API_KEY') ?? '').trim()
    const apiSecret = (deps.env('LIVEKIT_API_SECRET') ?? '').trim()
    if (!apiKey || !apiSecret) {
      return jsonResponse(503, { error: 'LiveKit webhook credentials are not configured' }, deps.env)
    }

    const rawBody = await req.text()
    if (!rawBody || rawBody.length > 256 * 1024) {
      return jsonResponse(400, { error: 'Invalid webhook payload size' }, deps.env)
    }

    const verified = await verifyLiveKitWebhook({
      authorizationHeader: req.headers.get('Authorization'),
      rawBody,
      apiKey,
      apiSecret,
      nowEpochSeconds: Math.floor(nowMs() / 1000),
    })

    if (!verified.ok) {
      return jsonResponse(401, { error: 'Unauthorized webhook', reason: verified.reason }, deps.env)
    }

    let eventPayload: LiveKitWebhookPayload
    try {
      eventPayload = JSON.parse(rawBody) as LiveKitWebhookPayload
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON webhook body' }, deps.env)
    }

    const eventType = typeof eventPayload.event === 'string' ? eventPayload.event.trim() : ''
    const roomName = typeof eventPayload.room?.name === 'string' ? eventPayload.room.name.trim() : ''
    const participantIdentity = typeof eventPayload.participant?.identity === 'string'
      ? eventPayload.participant.identity.trim()
      : null
    const eventId = typeof eventPayload.id === 'string' && eventPayload.id.trim()
      ? eventPayload.id.trim()
      : `${eventType}:${roomName}:${participantIdentity ?? 'room'}:${String(eventPayload.createdAt ?? '')}`

    if (!eventType || !roomName) {
      return jsonResponse(200, { received: true, applied: false, reason: 'missing_room_or_event' }, deps.env)
    }

    if (!SUPPORTED_WEBHOOK_EVENTS.has(eventType)) {
      return jsonResponse(200, { received: true, applied: false, reason: 'ignored_event_type' }, deps.env)
    }

    const db = getServiceDbContext(deps.env, fetcher)
    if (!db) {
      return jsonResponse(503, { error: 'Calling backend configuration incomplete' }, deps.env)
    }

    const rpcRes = await serviceRpc<ReconcileResult>(db, 'rpc_reconcile_livekit_webhook', {
      p_event_id: eventId,
      p_event_type: eventType,
      p_room_name: roomName,
      p_participant_identity: participantIdentity,
      p_payload: eventPayload,
    })

    if (!rpcRes.ok) {
      return jsonResponse(502, { error: 'Webhook reconciliation failed' }, deps.env)
    }

    const result = rpcRes.data ?? { applied: false }
    let callLogInserted = false

    // If reconciliation ended the call (e.g., room_finished or last participant dropped), write call_log & quiet remaining ringers
    if (result.applied && result.call_id && (eventType === 'room_finished' || eventType === 'participant_left' || eventType === 'participant_connection_aborted')) {
      const callQuery = await serviceSelect<CallRow>(
        db,
        `campus_calls?select=id,conversation_id,call_type,initiator_id,room_name,status,state_version,max_participants,created_at,connected_at,ended_at,expires_at,end_reason&id=eq.${result.call_id}&limit=1`,
      )
      const call = callQuery.data[0]
      if (call && isTerminalCallStatus(call.status)) {
        const logRes = await ensureCallLogMessage(db, call)
        callLogInserted = logRes.inserted

        if (fcm.isConfigured()) {
          const partQuery = await serviceSelect<CallParticipantRow>(
            db,
            `campus_call_participants?select=user_id&call_id=eq.${call.id}`,
          )
          const userIds = Array.from(new Set(partQuery.data.map((p) => p.user_id)))
          if (userIds.length > 0) {
            const inClause = userIds.map((u) => encodeURIComponent(u)).join(',')
            const tokRes = await serviceSelect<DeviceTokenTarget>(
              db,
              `device_tokens?select=id,user_id,token,platform,device_id,supports_calls&user_id=in.(${inClause})&platform=eq.android&supports_calls=eq.true`,
            )
            await fanOutCallFcm({
              db,
              fcm,
              targets: tokRes.data,
              androidTtlSeconds: 20,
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
          }
        }
      }
    }

    return jsonResponse(
      200,
      {
        received: true,
        ...result,
        call_log_inserted: callLogInserted,
      },
      deps.env,
    )
  }
}
