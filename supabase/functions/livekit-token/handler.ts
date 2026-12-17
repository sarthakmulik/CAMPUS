import {
  type CallParticipantRow,
  type CallRow,
  getServiceDbContext,
  isTerminalCallStatus,
  servicePatch,
  serviceSelect,
} from '../_shared/callDb.ts'
import { signLiveKitAccessToken } from '../_shared/livekitJwt.ts'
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

export type LiveKitTokenHandlerDeps = {
  env: EnvReader
  verifyAuth?: AuthVerifier
  fetcher?: typeof fetch
  nowMs?: () => number
  rateLimiter?: RateLimiter
}

type ProfileRow = {
  id: string
  username?: string | null
  full_name?: string | null
  avatar_url?: string | null
}

/**
 * Edge handler for minting short-lived, identity-bound LiveKit access tokens.
 * Never trusts client-supplied room names or participant identities — always
 * resolves them from authoritative `campus_calls` & `campus_call_participants`.
 */
export function createLiveKitTokenHandler(deps: LiveKitTokenHandlerDeps) {
  const verifyAuth = deps.verifyAuth ?? verifySupabaseCaller
  const fetcher = deps.fetcher ?? fetch
  const nowMs = deps.nowMs ?? (() => Date.now())
  const rateLimiter = deps.rateLimiter ?? new RateLimiter()
  const maxReqs = parseEnvInt(deps.env, 'CALL_TOKEN_RATE_LIMIT', 30)

  return async function handleLiveKitToken(req: Request): Promise<Response> {
    const preflight = handlePreflight(req, deps.env)
    if (preflight) return preflight

    if (req.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' }, deps.env)
    }

    const caller = await verifyAuth(req, deps.env)
    if (!caller) {
      return jsonResponse(401, { error: 'Authentication required' }, deps.env)
    }

    const rateKey = clientRateKey(req, `lk-tok:${caller.id}`)
    if (!rateLimiter.allow(rateKey, maxReqs, 60_000, nowMs())) {
      return jsonResponse(
        429,
        { error: 'Too many media token requests. Try again shortly.' },
        deps.env,
        { 'Retry-After': '15' },
      )
    }

    const body = await parseJsonBody(req)
    if (!body) {
      return jsonResponse(400, { error: 'Invalid JSON request body' }, deps.env)
    }

    const callId = typeof body.call_id === 'string' ? body.call_id.trim().toLowerCase() : ''
    const deviceId = typeof body.device_id === 'string' ? body.device_id.trim() : ''
    if (!UUID_RE.test(callId)) {
      return jsonResponse(400, { error: 'Valid call_id is required' }, deps.env)
    }

    const livekitUrl = (deps.env('LIVEKIT_URL') ?? '').trim()
    const livekitApiKey = (deps.env('LIVEKIT_API_KEY') ?? '').trim()
    const livekitApiSecret = (deps.env('LIVEKIT_API_SECRET') ?? '').trim()
    if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
      return jsonResponse(
        503,
        { error: 'Real-time calling media server is not configured on this environment' },
        deps.env,
      )
    }

    const db = getServiceDbContext(deps.env, fetcher)
    if (!db) {
      return jsonResponse(503, { error: 'Calling backend configuration incomplete' }, deps.env)
    }

    const callQuery = await serviceSelect<CallRow>(
      db,
      `campus_calls?select=id,conversation_id,call_type,initiator_id,room_name,status,state_version,max_participants,expires_at&id=eq.${callId}&limit=1`,
    )
    if (!callQuery.ok) {
      return jsonResponse(502, { error: 'Unable to load call session' }, deps.env)
    }
    const call = callQuery.data[0]
    if (!call) {
      return jsonResponse(404, { error: 'Call not found' }, deps.env)
    }

    if (isTerminalCallStatus(call.status)) {
      return jsonResponse(409, { error: 'Call has already ended', status: call.status }, deps.env)
    }

    const expiresMs = Date.parse(call.expires_at)
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs()) {
      return jsonResponse(409, { error: 'Call session has expired', status: 'expired' }, deps.env)
    }

    const partQuery = await serviceSelect<CallParticipantRow>(
      db,
      `campus_call_participants?select=id,call_id,user_id,device_id,participant_identity,participant_role,invitation_status,media_connection_status,left_at,is_muted,is_camera_enabled&call_id=eq.${callId}&user_id=eq.${caller.id}&limit=1`,
    )
    if (!partQuery.ok) {
      return jsonResponse(502, { error: 'Unable to verify call participant' }, deps.env)
    }
    const participant = partQuery.data[0]
    if (!participant) {
      return jsonResponse(403, { error: 'Not a participant in this call' }, deps.env)
    }
    if (participant.invitation_status !== 'accepted' || participant.left_at) {
      return jsonResponse(
        403,
        { error: 'Accept the call before requesting a media token', invitation_status: participant.invitation_status },
        deps.env,
      )
    }
    if (participant.device_id && deviceId && participant.device_id !== deviceId) {
      return jsonResponse(
        409,
        { error: 'Call was accepted on another device', reason: 'accepted_on_other_device' },
        deps.env,
      )
    }

    const profileQuery = await serviceSelect<ProfileRow>(
      db,
      `profiles?select=id,username,full_name,avatar_url&id=eq.${caller.id}&limit=1`,
    )
    const profile = profileQuery.data[0]
    const displayName = (profile?.full_name || profile?.username || 'Student').slice(0, 80)

    const ttlSeconds = Math.max(60, Math.min(600, parseEnvInt(deps.env, 'LIVEKIT_TOKEN_TTL_SECONDS', 300)))
    const minted = await signLiveKitAccessToken({
      apiKey: livekitApiKey,
      apiSecret: livekitApiSecret,
      identity: participant.participant_identity,
      name: displayName,
      metadata: JSON.stringify({
        user_id: caller.id,
        call_id: call.id,
        role: participant.participant_role,
        avatar_url: profile?.avatar_url ?? null,
      }),
      ttlSeconds,
      nowEpochSeconds: Math.floor(nowMs() / 1000),
      grants: {
        room: call.room_name,
        roomJoin: true,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      },
    })

    // Mark participant connecting so telemetry/timeouts reflect live token minting
    const nowIso = new Date(nowMs()).toISOString()
    await servicePatch(db, `campus_call_participants?id=eq.${participant.id}`, {
      media_connection_status: participant.media_connection_status === 'connected' ? 'connected' : 'connecting',
      last_seen_at: nowIso,
      updated_at: nowIso,
    })

    if (call.status === 'accepted') {
      await servicePatch(db, `campus_calls?id=eq.${call.id}&status=eq.accepted`, {
        status: 'connecting_media',
        state_version: call.state_version + 1,
      })
    }

    return jsonResponse(
      200,
      {
        token: minted.token,
        url: livekitUrl,
        room_name: call.room_name,
        participant_identity: participant.participant_identity,
        expires_at: minted.expiresAt,
        expires_in: ttlSeconds,
        call_type: call.call_type,
      },
      deps.env,
    )
  }
}
