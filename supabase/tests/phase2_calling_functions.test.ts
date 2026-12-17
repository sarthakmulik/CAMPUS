import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { FcmClient, encodeBase64UrlBytes, isStaleFcmError } from '../functions/_shared/fcm.ts'
import { signLiveKitAccessToken, verifyLiveKitWebhook } from '../functions/_shared/livekitJwt.ts'
import { formatCallLogSummary, type CallRow } from '../functions/_shared/callDb.ts'
import { createLiveKitTokenHandler } from '../functions/livekit-token/handler.ts'
import { createCallSignalHandler } from '../functions/call-signal/handler.ts'
import { createLiveKitWebhookHandler } from '../functions/livekit-webhook/handler.ts'

const CALL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CONV_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_ALICE = '11111111-1111-4111-8111-111111111111'
const USER_BOB = '22222222-2222-4222-8222-222222222222'
const USER_MALLORY = '33333333-3333-4333-8333-333333333333'

const LK_KEY = 'devkey_campus_test'
const LK_SECRET = 'super_secret_livekit_hmac_signing_key_do_not_leak'
const SERVICE_ROLE_SECRET = 'service_role_secret_do_not_leak'

const makeEnv = (overrides: Record<string, string | undefined> = {}) => {
  const base: Record<string, string | undefined> = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_SECRET,
    LIVEKIT_URL: 'wss://campus-test.livekit.cloud',
    LIVEKIT_API_KEY: LK_KEY,
    LIVEKIT_API_SECRET: LK_SECRET,
    ...overrides,
  }
  return (key: string) => base[key]
}

const makeAuthVerifier = (userId: string | null) => async () =>
  userId ? { id: userId, jwt: `jwt-${userId}`, apikey: 'anon-key' } : null

async function generateTestServiceAccount(): Promise<string> {
  const kp = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey))
  let b64 = ''
  for (let i = 0; i < pkcs8.length; i += 1) b64 += String.fromCharCode(pkcs8[i])
  const pemBody = btoa(b64).match(/.{1,64}/g)?.join('\n') ?? ''
  return JSON.stringify({
    project_id: 'campus-firebase-test',
    client_email: 'firebase-adminsdk@campus-firebase-test.iam.gserviceaccount.com',
    private_key: `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----\n`,
  })
}

async function signWebhookAuthJwt(
  rawBody: string,
  apiKey = LK_KEY,
  apiSecret = LK_SECRET,
  claimsOverride: Record<string, unknown> = {},
): Promise<string> {
  const enc = new TextEncoder()
  const digestBuf = await crypto.subtle.digest('SHA-256', enc.encode(rawBody))
  const digestBytes = new Uint8Array(digestBuf)
  let bin = ''
  for (let i = 0; i < digestBytes.length; i += 1) bin += String.fromCharCode(digestBytes[i])
  const sha256B64 = btoa(bin)

  const headerB64 = encodeBase64UrlBytes(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
  const now = Math.floor(Date.now() / 1000)
  const payloadB64 = encodeBase64UrlBytes(
    enc.encode(
      JSON.stringify({
        iss: apiKey,
        nbf: now - 5,
        exp: now + 60,
        sha256: sha256B64,
        ...claimsOverride,
      }),
    ),
  )
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(apiSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${headerB64}.${payloadB64}`)))
  return `Bearer ${headerB64}.${payloadB64}.${encodeBase64UrlBytes(sig)}`
}

// ---------------------------------------------------------------------------
// 1. Shared FCM Client & Error Classification
// ---------------------------------------------------------------------------

test('FcmClient signs RS256 OAuth JWTs, caches token, handles 401 refresh & stale token classification', async () => {
  const invalidClient = new FcmClient(makeEnv({ FCM_SERVICE_ACCOUNT: '{bad json' }))
  assert.equal(invalidClient.isConfigured(), false)
  assert.equal(
    await invalidClient.sendDataMessage({ token: 'tok', data: { type: 'incoming_call' } }),
    'failed',
  )

  const serviceAccountJson = await generateTestServiceAccount()
  const client = new FcmClient(makeEnv({ FCM_SERVICE_ACCOUNT: serviceAccountJson }))
  assert.equal(client.isConfigured(), true)

  let oauthCalls = 0
  let fcmBodies: Array<Record<string, unknown>> = []
  let fcmResponses: Array<{ status: number; body?: unknown }> = [
    { status: 200, body: { name: 'projects/campus-firebase-test/messages/1' } },
    { status: 400, body: { error: { status: 'INVALID_ARGUMENT', details: [{ errorCode: 'UNREGISTERED' }] } } },
    { status: 401, body: { error: { status: 'UNAUTHENTICATED' } } },
    { status: 200, body: { name: 'projects/campus-firebase-test/messages/2' } },
  ]

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url)
    if (href.startsWith('https://oauth2.googleapis.com/token')) {
      oauthCalls += 1
      return new Response(JSON.stringify({ access_token: `oauth-tok-${oauthCalls}`, expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (href.includes('fcm.googleapis.com/v1/projects/campus-firebase-test/messages:send')) {
      fcmBodies.push(JSON.parse(String(init?.body ?? '{}')))
      const next = fcmResponses.shift() ?? { status: 200, body: {} }
      return new Response(JSON.stringify(next.body ?? {}), {
        status: next.status,
        headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error(`Unexpected URL: ${href}`)
  }) as typeof fetch

  const res1 = await client.sendDataMessage({
    token: 'fcm-tok-1',
    data: { type: 'incoming_call', call_id: CALL_ID },
    androidTtlSeconds: 40,
    collapseKey: `call_${CALL_ID}`,
    fetcher: mockFetch,
  })
  assert.equal(res1, 'ok')
  assert.equal(oauthCalls, 1)

  const sentMsg = fcmBodies[0].message as Record<string, unknown>
  assert.equal(sentMsg.notification, undefined, 'Android incoming call FCM must remain data-only')
  assert.deepEqual(sentMsg.android, { priority: 'high', ttl: '40s', collapse_key: `call_${CALL_ID}` })

  // Second send reuses cached OAuth token & detects UNREGISTERED as stale
  const res2 = await client.sendDataMessage({
    token: 'fcm-tok-dead',
    data: { type: 'incoming_call' },
    fetcher: mockFetch,
  })
  assert.equal(res2, 'stale')
  assert.equal(oauthCalls, 1)

  // 401 resets cached OAuth token so next call remints cleanly
  const res3 = await client.sendDataMessage({
    token: 'fcm-tok-1',
    data: { type: 'call_ended' },
    fetcher: mockFetch,
  })
  assert.equal(res3, 'failed')
  const res4 = await client.sendDataMessage({
    token: 'fcm-tok-1',
    data: { type: 'call_ended' },
    fetcher: mockFetch,
  })
  assert.equal(res4, 'ok')
  assert.equal(oauthCalls, 2)
  assert.equal(isStaleFcmError(404, null), true)
})

// ---------------------------------------------------------------------------
// 2. LiveKit JWT Signer & Webhook Verifier
// ---------------------------------------------------------------------------

test('signLiveKitAccessToken and verifyLiveKitWebhook enforce HS256 room claims and SHA-256 body digest', async () => {
  const minted = await signLiveKitAccessToken({
    apiKey: LK_KEY,
    apiSecret: LK_SECRET,
    identity: 'u_1111_aaaa',
    name: 'Alice',
    ttlSeconds: 300,
    nowEpochSeconds: 1_700_000_000,
    grants: { room: 'cmp_call_123', roomJoin: true, canPublish: true, canSubscribe: true },
  })
  const [h, p, s] = minted.token.split('.')
  const claims = JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
  assert.equal(claims.iss, LK_KEY)
  assert.equal(claims.sub, 'u_1111_aaaa')
  assert.equal(claims.video.room, 'cmp_call_123')
  assert.equal(claims.exp, 1_700_000_300)
  assert.ok(h && s && !minted.token.includes(LK_SECRET))

  const body = JSON.stringify({ id: 'evt-1', event: 'room_finished', room: { name: 'cmp_call_123' } })
  const validAuth = await signWebhookAuthJwt(body)
  assert.equal(
    (await verifyLiveKitWebhook({ authorizationHeader: validAuth, rawBody: body, apiKey: LK_KEY, apiSecret: LK_SECRET })).ok,
    true,
  )

  // Tampered body rejected
  assert.equal(
    (await verifyLiveKitWebhook({ authorizationHeader: validAuth, rawBody: body + ' ', apiKey: LK_KEY, apiSecret: LK_SECRET })).reason,
    'body_digest_mismatch',
  )
  // Wrong secret rejected
  assert.equal(
    (await verifyLiveKitWebhook({ authorizationHeader: validAuth, rawBody: body, apiKey: LK_KEY, apiSecret: 'wrong-secret' })).reason,
    'invalid_signature',
  )
  // Expired webhook token rejected
  const expiredAuth = await signWebhookAuthJwt(body, LK_KEY, LK_SECRET, { exp: 1_000 })
  assert.equal(
    (await verifyLiveKitWebhook({ authorizationHeader: expiredAuth, rawBody: body, apiKey: LK_KEY, apiSecret: LK_SECRET })).reason,
    'expired_token',
  )
})

// ---------------------------------------------------------------------------
// 3. livekit-token Endpoint Security & Identity Binding
// ---------------------------------------------------------------------------

test('livekit-token enforces auth, accepted status, device lock, terminal guard, and room-scoped minting', async () => {
  const futureIso = new Date(Date.now() + 60_000).toISOString()
  let callState: CallRow = {
    id: CALL_ID,
    conversation_id: CONV_ID,
    call_type: 'direct',
    initiator_id: USER_ALICE,
    room_name: 'cmp_call_test_room',
    status: 'accepted',
    state_version: 2,
    max_participants: 2,
    created_at: new Date().toISOString(),
    expires_at: futureIso,
  }
  let alicePart = {
    id: 'part-a',
    call_id: CALL_ID,
    user_id: USER_ALICE,
    device_id: 'dev-alice-1',
    participant_identity: 'u_alice_call',
    participant_role: 'caller',
    invitation_status: 'accepted',
    media_connection_status: 'disconnected',
    left_at: null as string | null,
  }
  let bobPart = {
    id: 'part-b',
    call_id: CALL_ID,
    user_id: USER_BOB,
    device_id: 'dev-bob-1',
    participant_identity: 'u_bob_call',
    participant_role: 'callee',
    invitation_status: 'invited',
    media_connection_status: 'disconnected',
    left_at: null as string | null,
  }
  const patches: Array<{ path: string; body: Record<string, unknown> }> = []

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url)
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
      patches.push({ path: href, body })
      return new Response(null, { status: 204 })
    }
    if (href.includes('/rest/v1/campus_calls?')) {
      return new Response(JSON.stringify([callState]), { status: 200 })
    }
    if (href.includes('/rest/v1/campus_call_participants?') && href.includes(`user_id=eq.${USER_ALICE}`)) {
      return new Response(JSON.stringify([alicePart]), { status: 200 })
    }
    if (href.includes('/rest/v1/campus_call_participants?') && href.includes(`user_id=eq.${USER_BOB}`)) {
      return new Response(JSON.stringify([bobPart]), { status: 200 })
    }
    if (href.includes('/rest/v1/campus_call_participants?') && href.includes(`user_id=eq.${USER_MALLORY}`)) {
      return new Response(JSON.stringify([]), { status: 200 })
    }
    if (href.includes('/rest/v1/profiles?')) {
      return new Response(JSON.stringify([{ id: USER_ALICE, full_name: 'Alice Dev', username: 'alice' }]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 404 })
  }) as typeof fetch

  // Unauthenticated denied
  const unauthHandler = createLiveKitTokenHandler({ env: makeEnv(), verifyAuth: makeAuthVerifier(null), fetcher: mockFetch })
  assert.equal(
    (await unauthHandler(new Request('https://fn.test', { method: 'POST', body: JSON.stringify({ call_id: CALL_ID }) }))).status,
    401,
  )

  // Non-participant denied
  const malloryHandler = createLiveKitTokenHandler({ env: makeEnv(), verifyAuth: makeAuthVerifier(USER_MALLORY), fetcher: mockFetch })
  assert.equal(
    (await malloryHandler(new Request('https://fn.test', { method: 'POST', body: JSON.stringify({ call_id: CALL_ID }) }))).status,
    403,
  )

  // Unaccepted invitee denied
  const bobHandler = createLiveKitTokenHandler({ env: makeEnv(), verifyAuth: makeAuthVerifier(USER_BOB), fetcher: mockFetch })
  assert.equal(
    (await bobHandler(new Request('https://fn.test', { method: 'POST', body: JSON.stringify({ call_id: CALL_ID }) }))).status,
    403,
  )

  // Split-brain second device denied with 409
  const aliceHandler = createLiveKitTokenHandler({ env: makeEnv(), verifyAuth: makeAuthVerifier(USER_ALICE), fetcher: mockFetch })
  const wrongDevRes = await aliceHandler(
    new Request('https://fn.test', {
      method: 'POST',
      body: JSON.stringify({ call_id: CALL_ID, device_id: 'dev-alice-2' }),
    }),
  )
  assert.equal(wrongDevRes.status, 409)

  // Valid accepted caller on matching device receives room-bound token
  const okRes = await aliceHandler(
    new Request('https://fn.test', {
      method: 'POST',
      body: JSON.stringify({ call_id: CALL_ID, device_id: 'dev-alice-1' }),
    }),
  )
  assert.equal(okRes.status, 200)
  const rawBody = await okRes.text()
  assert.equal(rawBody.includes(LK_SECRET), false, 'LIVEKIT_API_SECRET must never appear in response')
  assert.equal(rawBody.includes(SERVICE_ROLE_SECRET), false, 'SUPABASE_SERVICE_ROLE_KEY must never appear in response')
  const json = JSON.parse(rawBody) as { token: string; url: string; room_name: string; participant_identity: string }
  assert.equal(json.url, 'wss://campus-test.livekit.cloud')
  assert.equal(json.room_name, 'cmp_call_test_room')
  assert.equal(json.participant_identity, 'u_alice_call')
  assert.equal(patches.some((p) => p.body.status === 'connecting_media'), true)

  // Terminal call rejected cleanly
  callState = { ...callState, status: 'ended' }
  const endedRes = await aliceHandler(
    new Request('https://fn.test', {
      method: 'POST',
      body: JSON.stringify({ call_id: CALL_ID, device_id: 'dev-alice-1' }),
    }),
  )
  assert.equal(endedRes.status, 409)
})

// ---------------------------------------------------------------------------
// 4. call-signal FCM Dispatch, Stale Token Purge & Idempotent call_log
// ---------------------------------------------------------------------------

test('call-signal dispatches data-only FCM to invited recipients, purges stale tokens, and writes unique call_log', async () => {
  const fcmJson = await generateTestServiceAccount()
  let callState: CallRow = {
    id: CALL_ID,
    conversation_id: CONV_ID,
    call_type: 'direct',
    initiator_id: USER_ALICE,
    room_name: 'cmp_call_test_room',
    status: 'initiated',
    state_version: 1,
    max_participants: 2,
    created_at: new Date(Date.now() - 65_000).toISOString(),
    connected_at: new Date(Date.now() - 65_000).toISOString(),
    ended_at: null,
    expires_at: new Date(Date.now() + 40_000).toISOString(),
  }
  const participants = [
    { id: 'p1', call_id: CALL_ID, user_id: USER_ALICE, device_id: 'dev-a', participant_identity: 'u_a', participant_role: 'caller', invitation_status: 'accepted', left_at: null },
    { id: 'p2', call_id: CALL_ID, user_id: USER_BOB, device_id: null, participant_identity: 'u_b', participant_role: 'callee', invitation_status: 'invited', left_at: null },
  ]
  const deviceTokens = [
    { id: 'dt1', user_id: USER_BOB, token: 'bob-good-tok', platform: 'android', device_id: 'dev-b1', supports_calls: true },
    { id: 'dt2', user_id: USER_BOB, token: 'bob-dead-tok', platform: 'android', device_id: 'dev-b2', supports_calls: true },
  ]
  const chatLogs: Array<Record<string, unknown>> = []
  const deletedTokenQueries: string[] = []
  const fcmSentPayloads: Array<{ token: string; data: Record<string, string> }> = []

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url)
    if (href.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'fcm-oauth-1', expires_in: 3600 }), { status: 200 })
    }
    if (href.includes('fcm.googleapis.com/v1/')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { message: { token: string; data: Record<string, string> } }
      fcmSentPayloads.push(parsed.message)
      if (parsed.message.token === 'bob-dead-tok') {
        return new Response(JSON.stringify({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 400 })
      }
      return new Response(JSON.stringify({ name: 'msg/ok' }), { status: 200 })
    }
    if (init?.method === 'DELETE' && href.includes('/rest/v1/device_tokens?')) {
      deletedTokenQueries.push(href)
      return new Response(null, { status: 204 })
    }
    if (init?.method === 'POST' && href.endsWith('/rest/v1/chat_messages')) {
      const row = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
      chatLogs.push(row)
      return new Response('', { status: 201 })
    }
    if (href.includes('/rest/v1/campus_calls?')) return new Response(JSON.stringify([callState]), { status: 200 })
    if (href.includes('/rest/v1/campus_call_participants?')) return new Response(JSON.stringify(participants), { status: 200 })
    if (href.includes('/rest/v1/profiles?')) return new Response(JSON.stringify([{ id: USER_ALICE, full_name: 'Alice', avatar_url: 'https://cdn.test/a.jpg' }]), { status: 200 })
    if (href.includes('/rest/v1/device_tokens?')) return new Response(JSON.stringify(deviceTokens), { status: 200 })
    if (href.includes('/rest/v1/chat_messages?')) {
      return new Response(JSON.stringify(chatLogs.map((_, i) => ({ id: `log-${i}` }))), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 404 })
  }) as typeof fetch

  const aliceHandler = createCallSignalHandler({
    env: makeEnv({ FCM_SERVICE_ACCOUNT: fcmJson }),
    verifyAuth: makeAuthVerifier(USER_ALICE),
    fetcher: mockFetch,
  })

  // 1. Incoming ring reaches Bob's live token, omits secrets, and purges Bob's dead token
  const ringRes = await aliceHandler(
    new Request('https://fn.test', {
      method: 'POST',
      body: JSON.stringify({ action: 'ring', call_id: CALL_ID, device_id: 'dev-a' }),
    }),
  )
  assert.equal(ringRes.status, 200)
  const ringJson = (await ringRes.json()) as { sent: number; staleCleaned: number }
  assert.equal(ringJson.sent, 1)
  assert.equal(ringJson.staleCleaned, 1)
  assert.equal(deletedTokenQueries.length, 1)
  assert.equal(fcmSentPayloads[0].data.type, 'incoming_call')
  assert.equal(fcmSentPayloads[0].data.caller_name, 'Alice')
  assert.equal('token' in fcmSentPayloads[0].data, false, 'LiveKit token must never be sent in FCM push')

  // 2. End ring after call ends inserts one call_log row & second write skips duplicate
  callState = { ...callState, status: 'ended', ended_at: new Date().toISOString(), end_reason: 'hangup' }
  const endRes = await aliceHandler(
    new Request('https://fn.test', {
      method: 'POST',
      body: JSON.stringify({ action: 'end_ring', call_id: CALL_ID, device_id: 'dev-a' }),
    }),
  )
  assert.equal(endRes.status, 200)
  assert.equal(chatLogs.length, 1)
  assert.equal(chatLogs[0].shared_kind, 'call_log')
  assert.equal(chatLogs[0].shared_id, CALL_ID)
  assert.match(String(chatLogs[0].body), /^Video call · 01:0[45]$/)

  const dupLogRes = await aliceHandler(
    new Request('https://fn.test', {
      method: 'POST',
      body: JSON.stringify({ action: 'write_call_log', call_id: CALL_ID }),
    }),
  )
  const dupLogJson = (await dupLogRes.json()) as { call_log: { inserted: boolean; skippedReason?: string } }
  assert.equal(dupLogJson.call_log.inserted, false)
  assert.equal(dupLogJson.call_log.skippedReason, 'already_logged')
  assert.equal(chatLogs.length, 1)
})

// ---------------------------------------------------------------------------
// 5. livekit-webhook Signature Gate, RPC Reconciliation & push-deliver Reuse
// ---------------------------------------------------------------------------

test('livekit-webhook rejects forged calls and reconciles signed room_finished cleanly', async () => {
  const fcmJson = await generateTestServiceAccount()
  let rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = []
  let insertedLogs: Array<Record<string, unknown>> = []
  const endedCall: CallRow = {
    id: CALL_ID,
    conversation_id: CONV_ID,
    call_type: 'group',
    initiator_id: USER_ALICE,
    room_name: 'cmp_call_grp_room',
    status: 'ended',
    state_version: 5,
    max_participants: 6,
    created_at: new Date(Date.now() - 125_000).toISOString(),
    connected_at: new Date(Date.now() - 120_000).toISOString(),
    ended_at: new Date().toISOString(),
    expires_at: new Date().toISOString(),
    end_reason: 'room_finished',
  }

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url)
    if (href.endsWith('/rest/v1/rpc/rpc_reconcile_livekit_webhook')) {
      const args = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      rpcCalls.push({ fn: 'rpc_reconcile_livekit_webhook', args })
      return new Response(JSON.stringify({ applied: true, call_id: CALL_ID, state_version: 5 }), { status: 200 })
    }
    if (href.includes('/rest/v1/campus_calls?')) return new Response(JSON.stringify([endedCall]), { status: 200 })
    if (href.includes('/rest/v1/chat_messages?')) return new Response(JSON.stringify([]), { status: 200 })
    if (init?.method === 'POST' && href.endsWith('/rest/v1/chat_messages')) {
      insertedLogs.push(JSON.parse(String(init.body ?? '{}')))
      return new Response('', { status: 201 })
    }
    if (href.includes('/rest/v1/campus_call_participants?')) return new Response(JSON.stringify([{ user_id: USER_ALICE }]), { status: 200 })
    if (href.includes('/rest/v1/device_tokens?')) return new Response(JSON.stringify([]), { status: 200 })
    return new Response(JSON.stringify([]), { status: 404 })
  }) as typeof fetch

  const webhookHandler = createLiveKitWebhookHandler({
    env: makeEnv({ FCM_SERVICE_ACCOUNT: fcmJson }),
    fetcher: mockFetch,
  })

  const rawBody = JSON.stringify({
    id: 'lk-evt-99',
    event: 'room_finished',
    room: { name: 'cmp_call_grp_room' },
  })

  // Unsigned call fails closed with 401 before touching RPC
  const unauthRes = await webhookHandler(new Request('https://fn.test', { method: 'POST', body: rawBody }))
  assert.equal(unauthRes.status, 401)
  assert.equal(rpcCalls.length, 0)

  // Valid signed webhook reconciles RPC & inserts call_log
  const auth = await signWebhookAuthJwt(rawBody)
  const okRes = await webhookHandler(
    new Request('https://fn.test', {
      method: 'POST',
      headers: { Authorization: auth, 'content-type': 'application/webhook+json' },
      body: rawBody,
    }),
  )
  assert.equal(okRes.status, 200)
  const okJson = (await okRes.json()) as { applied: boolean; call_log_inserted: boolean }
  assert.equal(okJson.applied, true)
  assert.equal(okJson.call_log_inserted, true)
  assert.equal(rpcCalls.length, 1)
  assert.equal(rpcCalls[0].args.p_event_id, 'lk-evt-99')
  assert.equal(insertedLogs[0].body, 'Group video call · 02:00')
})

test('push-deliver reuses shared _shared/fcm.ts client without duplicate JWT signing logic', () => {
  const pushDeliverSrc = readFileSync(resolve(process.cwd(), 'supabase/functions/push-deliver/index.ts'), 'utf8')
  assert.ok(pushDeliverSrc.includes("from '../_shared/fcm.ts'"), 'push-deliver should import FcmClient from _shared/fcm.ts')
  assert.equal(pushDeliverSrc.includes('oauth2.googleapis.com/token'), false, 'push-deliver should not duplicate FCM OAuth fetch')
  assert.equal(
    formatCallLogSummary({
      id: CALL_ID,
      conversation_id: CONV_ID,
      call_type: 'direct',
      initiator_id: USER_ALICE,
      room_name: 'r',
      status: 'no_answer',
      state_version: 2,
      max_participants: 2,
      created_at: new Date().toISOString(),
      expires_at: new Date().toISOString(),
    }),
    'Missed video call',
  )
})
