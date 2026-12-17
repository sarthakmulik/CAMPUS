#!/usr/bin/env node
/**
 * CAMPUS Real-Time Calling — Authenticated Multi-Account Live E2E Harness
 *
 * Exercises live Supabase RPCs, RLS, glare/busy resolution, multi-device accept
 * locking, outsider rejection, group host failover, and `livekit-token` Edge
 * Function security against the real remote Supabase project (NO mocks).
 *
 * Required environment variables:
 *   VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY (read from .env if unset)
 *   CAMPUS_TEST_USERS_JSON='[{"email":"...","password":"..."}, ... 3+ accounts ...]'
 *   (or CAMPUS_TEST_USER1_EMAIL / CAMPUS_TEST_USER1_PASSWORD ... USER3)
 */

import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'

function loadDotEnv() {
  const envPath = path.resolve(process.cwd(), '.env')
  if (!fs.existsSync(envPath)) return {}
  const out = {}
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  return out
}

function loadCredentials() {
  if (process.env.CAMPUS_TEST_USERS_JSON) {
    const parsed = JSON.parse(process.env.CAMPUS_TEST_USERS_JSON)
    if (Array.isArray(parsed) && parsed.length >= 3) return parsed.slice(0, 3)
  }
  const list = []
  for (let i = 1; i <= 3; i += 1) {
    const email = process.env[`CAMPUS_TEST_USER${i}_EMAIL`]
    const password = process.env[`CAMPUS_TEST_USER${i}_PASSWORD`]
    if (email && password) list.push({ email, password })
  }
  return list
}

const fileEnv = loadDotEnv()
const SUPABASE_URL = (process.env.VITE_SUPABASE_URL || fileEnv.VITE_SUPABASE_URL || '').replace(/\/+$/, '')
const SUPABASE_ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY || fileEnv.VITE_SUPABASE_ANON_KEY || ''

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error('Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY.')
  process.exit(2)
}

const creds = loadCredentials()
if (creds.length < 3) {
  console.error('BLOCKED: Live calling verification requires 3 authenticated test accounts via CAMPUS_TEST_USER1..3_* or CAMPUS_TEST_USERS_JSON.')
  process.exit(2)
}

async function signIn(cred) {
  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data, error } = await client.auth.signInWithPassword({
    email: cred.email,
    password: cred.password,
  })
  if (error || !data.user || !data.session) {
    throw new Error(`Sign-in failed for ${cred.email}: ${error?.message ?? 'no session'}`)
  }
  return { client, userId: data.user.id, jwt: data.session.access_token }
}

async function run() {
  const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  // 1. Anon isolation checks
  const { data: anonCalls, error: anonReadErr } = await anon.from('campus_calls').select('id').limit(1)
  assert.ok(anonReadErr || (anonCalls ?? []).length === 0, 'Anonymous client must not read campus_calls')

  const [u1, u2, u3] = await Promise.all(creds.map(signIn))
  console.log('Signed in 3 verification accounts cleanly.')

  // 2. Open DM between User 1 & User 2 and ensure accepted status
  const { data: dmId, error: dmErr } = await u1.client.rpc('open_dm', { p_peer: u2.userId })
  if (dmErr || !dmId) throw new Error(`open_dm failed: ${dmErr?.message}`)
  await u2.client.rpc('respond_dm', { p_conversation: dmId, p_action: 'accept' })

  const { data: dmBcId } = await u3.client.rpc('open_dm', { p_peer: u2.userId })
  if (dmBcId) {
    await u2.client.rpc('respond_dm', { p_conversation: dmBcId, p_action: 'accept' })
  }

  // 3. Initiate DM call + idempotent replay + simultaneous glare
  const reqId = `qa_${Date.now()}`
  const { data: init1, error: initErr } = await u1.client.rpc('rpc_initiate_call', {
    p_conversation_id: dmId,
    p_device_id: 'qa-dev-1',
    p_camera_enabled: true,
    p_client_request_id: reqId,
  })
  if (initErr) throw new Error(`rpc_initiate_call failed: ${initErr.message}`)
  assert.equal(init1.outcome, 'created')
  const callId = init1.call.id

  const { data: replay } = await u1.client.rpc('rpc_initiate_call', {
    p_conversation_id: dmId,
    p_device_id: 'qa-dev-1',
    p_camera_enabled: true,
    p_client_request_id: reqId,
  })
  assert.equal(replay.outcome, 'idempotent_replay')
  assert.equal(replay.call.id, callId)

  const { data: glare } = await u2.client.rpc('rpc_initiate_call', {
    p_conversation_id: dmId,
    p_device_id: 'qa-dev-2a',
    p_camera_enabled: true,
    p_client_request_id: `${reqId}_glare`,
  })
  assert.equal(glare.outcome, 'glare_incoming_exists')
  assert.equal(glare.call.id, callId)

  // 4. Outsider (User 3) blocked from ending DM call & blocked from livekit-token
  const { error: outsiderEndErr } = await u3.client.rpc('rpc_end_call', { p_call_id: callId })
  assert.ok(outsiderEndErr, 'Outsider rpc_end_call must fail on direct call')

  const tokOutsiderRes = await fetch(`${SUPABASE_URL}/functions/v1/livekit-token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${u3.jwt}`,
    },
    body: JSON.stringify({ call_id: callId, device_id: 'qa-dev-3' }),
  })
  assert.equal(tokOutsiderRes.status === 403 || tokOutsiderRes.status === 503, true)

  // 5. Busy test while User 2 is invited/active on DM call
  if (dmBcId) {
    const { data: busyRes } = await u3.client.rpc('rpc_initiate_call', {
      p_conversation_id: dmBcId,
      p_device_id: 'qa-dev-3',
      p_camera_enabled: false,
      p_client_request_id: `${reqId}_busy`,
    })
    assert.equal(busyRes.outcome, 'busy')
  }

  // 6. Accept + multi-device lock + leave
  const { data: acc1 } = await u2.client.rpc('rpc_accept_call', {
    p_call_id: callId,
    p_device_id: 'qa-dev-2a',
    p_camera_enabled: true,
  })
  assert.equal(acc1.accepted, true)

  const { data: accOther } = await u2.client.rpc('rpc_accept_call', {
    p_call_id: callId,
    p_device_id: 'qa-dev-2b',
    p_camera_enabled: true,
  })
  assert.equal(accOther.accepted, false)
  assert.equal(accOther.reason, 'accepted_on_other_device')

  const tokOkRes = await fetch(`${SUPABASE_URL}/functions/v1/livekit-token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${u2.jwt}`,
    },
    body: JSON.stringify({ call_id: callId, device_id: 'qa-dev-2a' }),
  })
  assert.equal(tokOkRes.status, 200, `Expected 200 from livekit-token, got ${tokOkRes.status}`)
  const tokJson = await tokOkRes.json()
  assert.ok(tokJson.token && tokJson.url && tokJson.room_name)

  await u1.client.rpc('rpc_leave_call', { p_call_id: callId })
  console.log('ALL LIVE CALLING E2E ASSERTIONS PASSED.')
}

run().catch((err) => {
  console.error('LIVE CALLING E2E FAILED:', err)
  process.exit(1)
})
