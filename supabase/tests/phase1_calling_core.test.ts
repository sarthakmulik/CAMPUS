import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const migrationPath = resolve(process.cwd(), 'supabase/migrations/0115_campus_calling_core.sql')
const sql = readFileSync(migrationPath, 'utf8')

// ---------------------------------------------------------------------------
// 1. Static SQL Schema, RLS, ACL & Privilege Verification (0115)
// ---------------------------------------------------------------------------

test('0115 has valid transaction wrapping and balanced dollar-quoted blocks', () => {
  assert.match(sql, /^\s*begin;/im, 'missing begin;')
  assert.match(sql, /\bcommit;\s*$/im, 'missing commit;')
  const dollarQuotes = sql.match(/\$\$/g) ?? []
  assert.equal(dollarQuotes.length % 2, 0, 'unbalanced $$ dollar-quote delimiters')
})

test('0115 extends device_tokens cleanly without breaking existing tokens', () => {
  const cols = [
    'device_id text',
    "notification_permission_status text not null default 'granted'",
    'app_version_code integer',
    'supports_calls boolean not null default true',
    'last_active_at timestamptz not null default now()',
  ]
  for (const col of cols) {
    assert.ok(sql.includes(col), `missing device_tokens column definition: ${col}`)
  }
  assert.ok(sql.includes('device_tokens_device_id_uniq'), 'missing device_tokens_device_id_uniq index')
  assert.ok(
    sql.includes("coalesce(p_platform, '') not in ('android', 'ios')"),
    'upsert_call_device_status must null-safely validate platform',
  )
  assert.ok(
    sql.includes('revoke all on function public.upsert_call_device_status(text, text, text, text, integer, text, boolean) from public, anon'),
    'missing anon revoke on upsert_call_device_status',
  )
})

test('0115 preserves all existing chat_messages.shared_kind values plus call_log', () => {
  const expectedKinds = ['reel', 'post', 'profile', 'listing', 'event', 'td_invite', 'call_log']
  for (const kind of expectedKinds) {
    assert.ok(sql.includes(`'${kind}'`), `chat_messages_shared_kind_check missing '${kind}'`)
  }
})

test('0115 enforces RLS, zero direct client write policies on core tables, and strict SECURITY DEFINER search_path', () => {
  const rlsTables = [
    'campus_calls',
    'campus_call_participants',
    'campus_call_events',
    'campus_call_telemetry',
  ]
  for (const tbl of rlsTables) {
    assert.ok(
      sql.includes(`alter table public.${tbl} enable row level security;`),
      `RLS not enabled on ${tbl}`,
    )
  }

  // Zero direct INSERT/UPDATE/DELETE policies for clients on authoritative calling state tables
  assert.equal(
    /create policy\s+"[^"]+"\s+on\s+public\.(campus_calls|campus_call_participants|campus_call_events)\s+for\s+(insert|update|delete|all)/i.test(sql),
    false,
    'direct client write policy detected on authoritative calling table',
  )

  // campus_call_events must not even be readable directly by authenticated clients
  assert.ok(
    sql.includes('revoke all on public.campus_call_events from anon, public, authenticated;'),
    'campus_call_events must revoke all privileges from authenticated & anon',
  )

  // Every function with SECURITY DEFINER must set search_path = public
  const fnBlocks = sql.split(/create or replace function /i).slice(1)
  assert.equal(fnBlocks.length, 18, `expected 18 functions in 0115, found ${fnBlocks.length}`)
  const secDefBlocks = fnBlocks.filter((b) => /security\s+definer/i.test(b))
  assert.equal(secDefBlocks.length, 17, `expected 17 SECURITY DEFINER functions in 0115, found ${secDefBlocks.length}`)
  for (const block of secDefBlocks) {
    const fnName = block.split('(')[0].trim()
    assert.match(
      block,
      /set\s+search_path\s*=\s*public/i,
      `SECURITY DEFINER function ${fnName} missing SET search_path = public`,
    )
  }
})

test('0115 revokes public/anon from every RPC and restricts privileged functions to service_role', () => {
  const authenticatedRpcs = [
    'public.upsert_call_device_status(text, text, text, text, integer, text, boolean)',
    'public.campus_users_blocked(uuid, uuid)',
    'public.can_view_campus_call(uuid, uuid)',
    'public.campus_user_in_active_call(uuid, uuid)',
    'public.rpc_initiate_call(uuid, text, boolean, text)',
    'public.rpc_mark_ringing(uuid, text, text)',
    'public.rpc_accept_call(uuid, text, boolean, text)',
    'public.rpc_decline_call(uuid, text, text)',
    'public.rpc_cancel_call(uuid, text)',
    'public.rpc_join_group_call(uuid, text, boolean, text)',
    'public.rpc_leave_call(uuid, text)',
    'public.rpc_end_call(uuid, text, text)',
    'public.rpc_remove_call_participant(uuid, uuid, text)',
    'public.rpc_sync_participant_state(uuid, boolean, boolean, text)',
  ]

  for (const sig of authenticatedRpcs) {
    assert.ok(
      sql.includes(`revoke all on function ${sig} from public, anon;`),
      `missing public/anon revoke for ${sig}`,
    )
    assert.ok(
      sql.includes(`grant execute on function ${sig} to authenticated, service_role;`),
      `missing authenticated grant for ${sig}`,
    )
  }

  const serviceOnlyFns = [
    'public.campus_expire_call_if_due(uuid)',
    'public.rpc_reconcile_livekit_webhook(text, text, text, text, jsonb)',
    'public.rpc_expire_stale_calls()',
  ]
  for (const sig of serviceOnlyFns) {
    assert.ok(
      sql.includes(`revoke all on function ${sig} from public, anon, authenticated;`),
      `privileged function ${sig} must revoke authenticated`,
    )
  }
  assert.ok(
    sql.includes('grant execute on function public.rpc_reconcile_livekit_webhook(text, text, text, text, jsonb) to service_role;'),
  )
  assert.ok(
    sql.includes('grant execute on function public.rpc_expire_stale_calls() to service_role;'),
  )

  // Verify null-safe outsider authorization guard in rpc_end_call
  assert.ok(
    sql.includes("if v_part.id is null and coalesce(v_conv_role, '') not in ('admin', 'moderator') then"),
    'rpc_end_call must use coalesce(v_conv_role, \'\') for outsider rejection',
  )
})

test('0115 configures uniqueness indexes, Realtime publication, REPLICA IDENTITY FULL, and pg_cron expiry sweep', () => {
  assert.ok(sql.includes('campus_calls_one_active_per_conv_uniq'))
  assert.ok(sql.includes('unique (call_id, user_id)'))
  assert.ok(sql.includes('unique (call_id, event_id)'))
  assert.ok(sql.includes('alter table public.campus_calls replica identity full;'))
  assert.ok(sql.includes('alter table public.campus_call_participants replica identity full;'))
  assert.ok(sql.includes('alter publication supabase_realtime add table public.campus_calls;'))
  assert.ok(sql.includes('alter publication supabase_realtime add table public.campus_call_participants;'))
  assert.ok(sql.includes("'campus-calls-expire-sweep'"))
  assert.ok(sql.includes('select public.rpc_expire_stale_calls();'))
})

// ---------------------------------------------------------------------------
// 2. Deterministic Call State-Machine & Race Condition Simulator (mirrors 0115)
// ---------------------------------------------------------------------------

type CallStatus =
  | 'initiated'
  | 'ringing'
  | 'accepted'
  | 'connecting_media'
  | 'connected'
  | 'reconnecting'
  | 'ended'
  | 'declined'
  | 'cancelled'
  | 'no_answer'
  | 'busy'
  | 'failed'
  | 'expired'
  | 'unavailable'

type InvitationStatus =
  | 'invited'
  | 'ringing'
  | 'accepted'
  | 'declined'
  | 'missed'
  | 'cancelled'
  | 'left'
  | 'removed'
  | 'busy'

type MediaStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'failed'
type ParticipantRole = 'caller' | 'callee' | 'host' | 'moderator' | 'member'

interface CallRow {
  id: string
  conversation_id: string
  call_type: 'direct' | 'group'
  initiator_id: string
  room_name: string
  status: CallStatus
  state_version: number
  max_participants: number
  policy: {
    allow_member_start: boolean
    allow_member_join: boolean
    allow_member_invite: boolean
    host_can_remove: boolean
  }
  created_at: number
  ringing_started_at: number | null
  accepted_at: number | null
  connected_at: number | null
  ended_at: number | null
  expires_at: number
  ended_by: string | null
  end_reason: string | null
}

interface ParticipantRow {
  id: string
  call_id: string
  user_id: string
  device_id: string | null
  participant_identity: string
  participant_role: ParticipantRole
  invitation_status: InvitationStatus
  media_connection_status: MediaStatus
  joined_at: number | null
  left_at: number | null
  is_muted: boolean
  is_camera_enabled: boolean
}

interface ConversationRow {
  id: string
  kind: 'dm' | 'group'
  status: 'accepted' | 'pending' | 'rejected'
  members: Array<{ user_id: string; role: 'admin' | 'moderator' | 'member' }>
}

const TERMINAL_STATUSES = new Set<CallStatus>([
  'ended',
  'declined',
  'cancelled',
  'no_answer',
  'busy',
  'failed',
  'expired',
  'unavailable',
])

class CallingDatabaseSimulator {
  now = 1_700_000_000_000
  seq = 0
  conversations = new Map<string, ConversationRow>()
  blocks = new Set<string>()
  calls = new Map<string, CallRow>()
  participants: ParticipantRow[] = []
  events = new Set<string>() // `${call_id}:${event_id}`
  eventActors = new Map<string, string>() // `${event_id}:${actor_id}` -> call_id

  seedConversation(conv: ConversationRow) {
    this.conversations.set(conv.id, conv)
  }

  block(blocker: string, blocked: string) {
    this.blocks.add(`${blocker}:${blocked}`)
  }

  private areBlocked(a: string, b: string) {
    return this.blocks.has(`${a}:${b}`) || this.blocks.has(`${b}:${a}`)
  }

  private isTerminal(s: CallStatus) {
    return TERMINAL_STATUSES.has(s)
  }

  private nextUuid(prefix: string) {
    this.seq += 1
    return `${prefix}-${String(this.seq).padStart(4, '0')}`
  }

  private activeCallForUser(userId: string, excludeCallId: string | null = null): CallRow | null {
    for (const p of this.participants) {
      if (p.user_id !== userId) continue
      if (!['invited', 'ringing', 'accepted'].includes(p.invitation_status)) continue
      if (p.left_at !== null) continue
      const call = this.calls.get(p.call_id)
      if (!call || call.id === excludeCallId) continue
      if (!this.isTerminal(call.status)) return call
    }
    return null
  }

  expireIfDue(callId: string): boolean {
    const call = this.calls.get(callId)
    if (!call || this.isTerminal(call.status)) return false
    if (call.expires_at > this.now) return false

    const nextStatus: CallStatus = ['initiated', 'ringing'].includes(call.status) ? 'no_answer' : 'expired'
    call.status = nextStatus
    call.ended_at = this.now
    call.end_reason = nextStatus === 'no_answer' ? 'ring_timeout' : 'session_expired'
    call.state_version += 1

    for (const p of this.participants) {
      if (p.call_id !== callId || p.left_at !== null) continue
      if (['invited', 'ringing'].includes(p.invitation_status)) {
        p.invitation_status = 'missed'
      }
      p.media_connection_status = 'disconnected'
      p.left_at = this.now
    }
    this.events.add(`${callId}:expire:${call.state_version}`)
    return true
  }

  rpcInitiateCall(
    me: string,
    conversationId: string,
    deviceId: string | null = null,
    cameraEnabled = true,
    clientRequestId: string | null = null,
  ) {
    if (!me) throw new Error('42501: Sign in to place a call.')
    const reqKey = clientRequestId?.trim() || null
    if (reqKey) {
      const existingId = this.eventActors.get(`init:${reqKey}:${me}`)
      if (existingId) {
        return { outcome: 'idempotent_replay', call: { ...this.calls.get(existingId)! } }
      }
    }

    const conv = this.conversations.get(conversationId)
    if (!conv || !['dm', 'group'].includes(conv.kind)) throw new Error('22023: Unsupported conversation.')
    if (conv.status !== 'accepted') throw new Error('42501: Accept this conversation before starting a call.')

    const myMember = conv.members.find((m) => m.user_id === me)
    if (!myMember) throw new Error('42501: You are not a member of this conversation.')

    const callType: 'direct' | 'group' = conv.kind === 'dm' ? 'direct' : 'group'
    let peerId: string | null = null
    if (callType === 'direct') {
      peerId = conv.members.find((m) => m.user_id !== me)?.user_id ?? null
      if (!peerId) throw new Error('22023: Direct message peer not found.')
      if (this.areBlocked(me, peerId)) throw new Error('42501: This classmate is unavailable for calls.')
    }

    for (const c of this.calls.values()) {
      if (c.conversation_id === conversationId && !this.isTerminal(c.status)) {
        if (!this.expireIfDue(c.id)) {
          if (c.initiator_id === me) return { outcome: 'already_active_caller', call: { ...c } }
          return {
            outcome: callType === 'direct' ? 'glare_incoming_exists' : 'existing_group_call',
            call: { ...c },
          }
        }
      }
    }

    const myConflict = this.activeCallForUser(me)
    if (myConflict && !this.expireIfDue(myConflict.id)) {
      throw new Error('40900: Finish your current call before starting a new one.')
    }

    if (callType === 'direct' && peerId) {
      const peerConflict = this.activeCallForUser(peerId)
      if (peerConflict && !this.expireIfDue(peerConflict.id)) {
        const busyId = this.nextUuid('call')
        const busyCall: CallRow = {
          id: busyId,
          conversation_id: conversationId,
          call_type: 'direct',
          initiator_id: me,
          room_name: `cmp_busy_${busyId}`,
          status: 'busy',
          state_version: 1,
          max_participants: 2,
          policy: { allow_member_start: true, allow_member_join: true, allow_member_invite: true, host_can_remove: true },
          created_at: this.now,
          ringing_started_at: null,
          accepted_at: null,
          connected_at: null,
          ended_at: this.now,
          expires_at: this.now,
          ended_by: null,
          end_reason: 'callee_busy',
        }
        this.calls.set(busyId, busyCall)
        if (reqKey) this.eventActors.set(`init:${reqKey}:${me}`, busyId)
        return { outcome: 'busy', call: { ...busyCall } }
      }
    }

    const callId = this.nextUuid('call')
    const newCall: CallRow = {
      id: callId,
      conversation_id: conversationId,
      call_type: callType,
      initiator_id: me,
      room_name: `cmp_call_${callId}`,
      status: 'initiated',
      state_version: 1,
      max_participants: callType === 'direct' ? 2 : 6,
      policy: { allow_member_start: true, allow_member_join: true, allow_member_invite: true, host_can_remove: true },
      created_at: this.now,
      ringing_started_at: null,
      accepted_at: null,
      connected_at: null,
      ended_at: null,
      expires_at: this.now + 45_000,
      ended_by: null,
      end_reason: null,
    }
    this.calls.set(callId, newCall)
    this.participants.push({
      id: this.nextUuid('part'),
      call_id: callId,
      user_id: me,
      device_id: deviceId,
      participant_identity: `u_${me}_${callId}`,
      participant_role: callType === 'direct' ? 'caller' : 'host',
      invitation_status: 'accepted',
      media_connection_status: 'disconnected',
      joined_at: this.now,
      left_at: null,
      is_muted: false,
      is_camera_enabled: cameraEnabled,
    })
    for (const m of conv.members) {
      if (m.user_id === me) continue
      if (callType === 'group' && this.areBlocked(me, m.user_id)) continue
      this.participants.push({
        id: this.nextUuid('part'),
        call_id: callId,
        user_id: m.user_id,
        device_id: null,
        participant_identity: `u_${m.user_id}_${callId}`,
        participant_role: callType === 'direct' ? 'callee' : m.role === 'member' ? 'member' : 'moderator',
        invitation_status: 'invited',
        media_connection_status: 'disconnected',
        joined_at: null,
        left_at: null,
        is_muted: false,
        is_camera_enabled: true,
      })
    }
    if (reqKey) this.eventActors.set(`init:${reqKey}:${me}`, callId)
    return { outcome: 'created', call: { ...newCall } }
  }

  rpcAcceptCall(me: string, callId: string, deviceId: string | null = null, cameraEnabled = true) {
    const call = this.calls.get(callId)
    if (!call) throw new Error('22023: Call not found.')
    if (this.expireIfDue(callId) || this.isTerminal(call.status)) {
      return { accepted: false, reason: call.status, call: { ...call } }
    }
    if (this.areBlocked(me, call.initiator_id)) {
      return { accepted: false, reason: 'unavailable', call: { ...call } }
    }

    let part = this.participants.find((p) => p.call_id === callId && p.user_id === me)
    if (!part) {
      const conv = this.conversations.get(call.conversation_id)
      const isMember = conv?.members.some((m) => m.user_id === me) ?? false
      if (call.call_type === 'group' && call.policy.allow_member_join && isMember) {
        part = {
          id: this.nextUuid('part'),
          call_id: callId,
          user_id: me,
          device_id: deviceId,
          participant_identity: `u_${me}_${callId}`,
          participant_role: 'member',
          invitation_status: 'invited',
          media_connection_status: 'disconnected',
          joined_at: null,
          left_at: null,
          is_muted: false,
          is_camera_enabled: cameraEnabled,
        }
        this.participants.push(part)
      } else {
        throw new Error('42501: Not invited to this call.')
      }
    }

    if (part.invitation_status === 'removed') {
      throw new Error('42501: You were removed from this call.')
    }

    if (part.invitation_status === 'accepted' && part.left_at === null) {
      if (part.device_id && deviceId && part.device_id !== deviceId) {
        return { accepted: false, reason: 'accepted_on_other_device', call: { ...call }, participant: { ...part } }
      }
      return { accepted: true, idempotent: true, call: { ...call }, participant: { ...part } }
    }

    const other = this.activeCallForUser(me, callId)
    if (other && !this.expireIfDue(other.id)) {
      return { accepted: false, reason: 'busy_in_other_call', call: { ...call } }
    }

    if (call.call_type === 'group') {
      const activeCnt = this.participants.filter(
        (p) => p.call_id === callId && p.user_id !== me && p.invitation_status === 'accepted' && p.left_at === null,
      ).length
      if (activeCnt >= call.max_participants) {
        return { accepted: false, reason: 'room_full', call: { ...call } }
      }
    }

    part.invitation_status = 'accepted'
    part.device_id = deviceId ?? part.device_id
    part.is_camera_enabled = cameraEnabled
    part.left_at = null
    if (['initiated', 'ringing'].includes(call.status)) {
      call.status = 'accepted'
      call.accepted_at ??= this.now
      call.expires_at = Math.max(call.expires_at, this.now + 45_000)
    }
    call.state_version += 1
    return { accepted: true, call: { ...call }, participant: { ...part } }
  }

  rpcDeclineCall(me: string, callId: string, reason = 'declined') {
    const call = this.calls.get(callId)
    if (!call) throw new Error('22023: Call not found.')
    if (this.expireIfDue(callId) || this.isTerminal(call.status)) {
      return { declined: false, call: { ...call } }
    }
    const part = this.participants.find((p) => p.call_id === callId && p.user_id === me)
    if (!part) throw new Error('42501: Not authorized to decline this call.')
    if (['accepted', 'removed', 'left'].includes(part.invitation_status)) {
      return {
        declined: false,
        reason: part.invitation_status === 'accepted' ? 'already_accepted' : part.invitation_status,
        call: { ...call },
      }
    }
    part.invitation_status = 'declined'
    part.media_connection_status = 'disconnected'
    part.left_at ??= this.now
    if (call.call_type === 'direct' && ['initiated', 'ringing'].includes(call.status)) {
      call.status = 'declined'
      call.ended_at = this.now
      call.ended_by = me
      call.end_reason = reason
    }
    call.state_version += 1
    return { declined: true, call: { ...call } }
  }

  rpcCancelCall(me: string, callId: string) {
    const call = this.calls.get(callId)
    if (!call) throw new Error('22023: Call not found.')
    if (call.initiator_id !== me) throw new Error('42501: Only the caller can cancel an outgoing call.')
    if (this.expireIfDue(callId) || this.isTerminal(call.status)) {
      return { cancelled: false, call: { ...call } }
    }
    if (!['initiated', 'ringing'].includes(call.status)) {
      return { cancelled: false, reason: 'already_accepted', call: { ...call } }
    }
    call.status = 'cancelled'
    call.ended_at = this.now
    call.ended_by = me
    call.end_reason = 'caller_cancelled'
    call.state_version += 1
    for (const p of this.participants) {
      if (p.call_id === callId && p.left_at === null) {
        if (['invited', 'ringing'].includes(p.invitation_status)) p.invitation_status = 'cancelled'
        p.media_connection_status = 'disconnected'
        p.left_at = this.now
      }
    }
    return { cancelled: true, call: { ...call } }
  }

  rpcJoinGroupCall(me: string, conversationId: string, deviceId: string | null = null, cameraEnabled = true) {
    const existing = [...this.calls.values()].find(
      (c) => c.conversation_id === conversationId && c.call_type === 'group' && !this.isTerminal(c.status),
    )
    if (existing && !this.expireIfDue(existing.id)) {
      const acc = this.rpcAcceptCall(me, existing.id, deviceId, cameraEnabled)
      return {
        outcome: acc.accepted ? 'joined_existing' : acc.reason ?? 'denied',
        call: acc.call,
        participant: acc.participant,
      }
    }
    return this.rpcInitiateCall(me, conversationId, deviceId, cameraEnabled)
  }

  rpcLeaveCall(me: string, callId: string) {
    const call = this.calls.get(callId)
    if (!call) throw new Error('22023: Call not found.')
    const part = this.participants.find((p) => p.call_id === callId && p.user_id === me)
    if (!part) throw new Error('42501: Not a participant in this call.')
    if (part.invitation_status !== 'removed') part.invitation_status = 'left'
    part.media_connection_status = 'disconnected'
    part.left_at ??= this.now

    if (!this.isTerminal(call.status)) {
      if (call.call_type === 'direct') {
        call.status = 'ended'
        call.ended_at = this.now
        call.ended_by = me
        call.end_reason = 'participant_left'
        call.state_version += 1
        for (const p of this.participants) {
          if (p.call_id === callId && p.left_at === null) {
            p.media_connection_status = 'disconnected'
            p.left_at = this.now
          }
        }
      } else {
        const remaining = this.participants.filter(
          (p) => p.call_id === callId && p.left_at === null && ['accepted', 'invited', 'ringing'].includes(p.invitation_status),
        )
        if (remaining.length === 0) {
          call.status = 'ended'
          call.ended_at = this.now
          call.ended_by = me
          call.end_reason = 'all_left'
          call.state_version += 1
        } else {
          if (part.participant_role === 'host') {
            const candidates = remaining
              .filter((p) => p.invitation_status === 'accepted')
              .sort((a, b) => Number(b.participant_role === 'moderator') - Number(a.participant_role === 'moderator'))
            if (candidates[0]) candidates[0].participant_role = 'host'
          }
          call.state_version += 1
        }
      }
    }
    return { left: true, call: { ...call } }
  }

  rpcEndCall(me: string, callId: string, reason = 'ended') {
    const call = this.calls.get(callId)
    if (!call) throw new Error('22023: Call not found.')
    const part = this.participants.find((p) => p.call_id === callId && p.user_id === me)
    const convRole = this.conversations.get(call.conversation_id)?.members.find((m) => m.user_id === me)?.role ?? ''
    if (!part && !['admin', 'moderator'].includes(convRole)) {
      throw new Error('42501: Not authorized to end this call.')
    }
    if (call.call_type === 'group' && part?.participant_role !== 'host' && !['admin', 'moderator'].includes(convRole)) {
      throw new Error('42501: Only the call host or a group moderator can end this call for everyone.')
    }
    if (this.isTerminal(call.status)) return { ended: false, idempotent: true, call: { ...call } }
    call.status = 'ended'
    call.ended_at = this.now
    call.ended_by = me
    call.end_reason = reason
    call.state_version += 1
    for (const p of this.participants) {
      if (p.call_id === callId && p.left_at === null) {
        p.media_connection_status = 'disconnected'
        p.left_at = this.now
      }
    }
    return { ended: true, call: { ...call } }
  }

  rpcRemoveParticipant(me: string, callId: string, targetUserId: string) {
    const call = this.calls.get(callId)
    if (!call || call.call_type !== 'group') throw new Error('22023: Group call only.')
    const actorPart = this.participants.find((p) => p.call_id === callId && p.user_id === me)
    const convRole = this.conversations.get(call.conversation_id)?.members.find((m) => m.user_id === me)?.role ?? ''
    if (actorPart?.participant_role !== 'host' && !['admin', 'moderator'].includes(convRole)) {
      throw new Error('42501: Only hosts or group moderators can remove participants.')
    }
    const target = this.participants.find((p) => p.call_id === callId && p.user_id === targetUserId)
    if (!target) throw new Error('22023: Target user is not in this call.')
    if (target.participant_role === 'host' && convRole !== 'admin') {
      throw new Error('42501: The host cannot be removed this way.')
    }
    target.invitation_status = 'removed'
    target.media_connection_status = 'disconnected'
    target.left_at ??= this.now
    call.state_version += 1
    return { removed: true, call: { ...call }, participant: { ...target } }
  }

  rpcReconcileLivekitWebhook(eventId: string, eventType: string, roomName: string, identity: string | null = null) {
    const call = [...this.calls.values()].find((c) => c.room_name === roomName)
    if (!call) return { applied: false, reason: 'unknown_room' }
    const key = `${call.id}:lk:${eventId}`
    if (this.events.has(key)) return { applied: false, reason: 'duplicate_webhook' }
    this.events.add(key)

    if (this.isTerminal(call.status)) return { applied: false, reason: 'already_terminal' }

    if (eventType === 'participant_joined' && identity) {
      const p = this.participants.find((x) => x.call_id === call.id && x.participant_identity === identity)
      if (p) {
        p.media_connection_status = 'connected'
        p.joined_at ??= this.now
        p.left_at = null
        if (['accepted', 'connecting_media', 'reconnecting'].includes(call.status)) {
          call.status = 'connected'
          call.connected_at ??= this.now
          call.expires_at = this.now + 12 * 3600 * 1000
          call.state_version += 1
        }
      }
    } else if (eventType === 'room_finished') {
      call.status = 'ended'
      call.ended_at = this.now
      call.end_reason = 'room_finished'
      call.state_version += 1
    }
    return { applied: true, call_id: call.id, state_version: call.state_version }
  }
}

test('Call state-machine resolves idempotent replay, DM glare, and busy conflicts deterministically', () => {
  const sim = new CallingDatabaseSimulator()
  sim.seedConversation({
    id: 'dm-ab',
    kind: 'dm',
    status: 'accepted',
    members: [
      { user_id: 'alice', role: 'member' },
      { user_id: 'bob', role: 'member' },
    ],
  })
  sim.seedConversation({
    id: 'dm-bc',
    kind: 'dm',
    status: 'accepted',
    members: [
      { user_id: 'bob', role: 'member' },
      { user_id: 'carol', role: 'member' },
    ],
  })

  const first = sim.rpcInitiateCall('alice', 'dm-ab', 'dev-a1', true, 'req-1')
  assert.equal(first.outcome, 'created')

  // Idempotent retry by caller returns same call row
  const replay = sim.rpcInitiateCall('alice', 'dm-ab', 'dev-a1', true, 'req-1')
  assert.equal(replay.outcome, 'idempotent_replay')
  assert.equal(replay.call.id, first.call.id)

  // Simultaneous DM glare: Bob tries to initiate on dm-ab before receiving Alice's invite
  const glare = sim.rpcInitiateCall('bob', 'dm-ab', 'dev-b1', true, 'req-2')
  assert.equal(glare.outcome, 'glare_incoming_exists')
  assert.equal(glare.call.id, first.call.id)

  // Carol calls Bob while Bob has active incoming/ongoing call with Alice -> terminal busy
  const busyRes = sim.rpcInitiateCall('carol', 'dm-bc', 'dev-c1', false, 'req-3')
  assert.equal(busyRes.outcome, 'busy')
  assert.equal(busyRes.call.status, 'busy')
  assert.ok(busyRes.call.ended_at !== null)

  // After Alice & Bob end their call, Carol can call Bob cleanly (busy row was terminal)
  sim.rpcEndCall('alice', first.call.id, 'hangup')
  const afterEnd = sim.rpcInitiateCall('carol', 'dm-bc', 'dev-c1', false, 'req-4')
  assert.equal(afterEnd.outcome, 'created')
})

test('Multi-device accept lock, cancel/accept race, terminal immutability, and outsider rejection', () => {
  const sim = new CallingDatabaseSimulator()
  sim.seedConversation({
    id: 'dm-ab',
    kind: 'dm',
    status: 'accepted',
    members: [
      { user_id: 'alice', role: 'member' },
      { user_id: 'bob', role: 'member' },
    ],
  })

  const { call } = sim.rpcInitiateCall('alice', 'dm-ab', 'dev-a1', true, 'req-10')

  // Outsider cannot end DM call
  assert.throws(() => sim.rpcEndCall('mallory', call.id), /Not authorized/)

  // Bob accepts on phone
  const accPhone = sim.rpcAcceptCall('bob', call.id, 'bob-phone', true)
  assert.equal(accPhone.accepted, true)
  assert.equal(accPhone.call.status, 'accepted')

  // Same phone idempotently retries
  const accPhoneRetry = sim.rpcAcceptCall('bob', call.id, 'bob-phone', true)
  assert.equal(accPhoneRetry.accepted, true)
  assert.equal(accPhoneRetry.idempotent, true)

  // Bob's tablet receives split-brain guard
  const accTablet = sim.rpcAcceptCall('bob', call.id, 'bob-tablet', true)
  assert.equal(accTablet.accepted, false)
  assert.equal(accTablet.reason, 'accepted_on_other_device')

  // Alice's late cancel loses to accepted state
  const cancelAfterAccept = sim.rpcCancelCall('alice', call.id)
  assert.equal(cancelAfterAccept.cancelled, false)
  assert.equal(cancelAfterAccept.reason, 'already_accepted')

  // End call & ensure terminal immutability
  sim.rpcEndCall('bob', call.id)
  const declineAfterEnd = sim.rpcDeclineCall('bob', call.id)
  assert.equal(declineAfterEnd.declined, false)
  const lkAfterEnd = sim.rpcReconcileLivekitWebhook('evt-late', 'participant_joined', call.room_name, 'u_bob_' + call.id)
  assert.equal(lkAfterEnd.applied, false)
  assert.equal(lkAfterEnd.reason, 'already_terminal')
})

test('Group call join, max_participants capacity, removal lock-out, host promotion, and LiveKit dedupe', () => {
  const sim = new CallingDatabaseSimulator()
  sim.seedConversation({
    id: 'grp-1',
    kind: 'group',
    status: 'accepted',
    members: [
      { user_id: 'host', role: 'admin' },
      { user_id: 'mod', role: 'moderator' },
      { user_id: 'm1', role: 'member' },
      { user_id: 'm2', role: 'member' },
      { user_id: 'm3', role: 'member' },
      { user_id: 'm4', role: 'member' },
      { user_id: 'm5', role: 'member' },
    ],
  })

  const started = sim.rpcJoinGroupCall('host', 'grp-1', 'dev-h', true)
  assert.equal(started.outcome, 'created')
  const callId = started.call.id

  // Moderator & 5 members try joining; max_participants = 6, host is already 1 -> 5 more allowed, 6th hits room_full
  assert.equal(sim.rpcJoinGroupCall('mod', 'grp-1', 'dev-m').outcome, 'joined_existing')
  assert.equal(sim.rpcJoinGroupCall('m1', 'grp-1', 'dev-1').outcome, 'joined_existing')
  assert.equal(sim.rpcJoinGroupCall('m2', 'grp-1', 'dev-2').outcome, 'joined_existing')
  assert.equal(sim.rpcJoinGroupCall('m3', 'grp-1', 'dev-3').outcome, 'joined_existing')
  assert.equal(sim.rpcJoinGroupCall('m4', 'grp-1', 'dev-4').outcome, 'joined_existing')
  const full = sim.rpcJoinGroupCall('m5', 'grp-1', 'dev-5')
  assert.equal(full.outcome, 'room_full')

  // Host removes m4 -> m4 cannot rejoin and cannot overwrite status with decline
  sim.rpcRemoveParticipant('host', callId, 'm4')
  assert.throws(() => sim.rpcAcceptCall('m4', callId, 'dev-4'), /removed/)
  const declineRemoved = sim.rpcDeclineCall('m4', callId)
  assert.equal(declineRemoved.declined, false)
  assert.equal(declineRemoved.reason, 'removed')

  // LiveKit webhook promotes accepted -> connected and dedupes identical event_id
  const wh1 = sim.rpcReconcileLivekitWebhook('wh-1', 'participant_joined', started.call.room_name, `u_host_${callId}`)
  assert.equal(wh1.applied, true)
  assert.equal(sim.calls.get(callId)?.status, 'connected')
  const wh1Dup = sim.rpcReconcileLivekitWebhook('wh-1', 'participant_joined', started.call.room_name, `u_host_${callId}`)
  assert.equal(wh1Dup.applied, false)
  assert.equal(wh1Dup.reason, 'duplicate_webhook')

  // Host leaves -> moderator becomes host, call stays connected until remaining participants leave
  sim.rpcLeaveCall('host', callId)
  const promotedMod = sim.participants.find((p) => p.call_id === callId && p.user_id === 'mod')
  assert.equal(promotedMod?.participant_role, 'host')
  assert.equal(sim.calls.get(callId)?.status, 'connected')
})

test('Blocking, pending DM restriction, and automatic ring expiry work consistently', () => {
  const sim = new CallingDatabaseSimulator()
  sim.seedConversation({
    id: 'dm-pending',
    kind: 'dm',
    status: 'pending',
    members: [
      { user_id: 'alice', role: 'member' },
      { user_id: 'bob', role: 'member' },
    ],
  })
  assert.throws(() => sim.rpcInitiateCall('alice', 'dm-pending'), /Accept this conversation/)

  sim.seedConversation({
    id: 'dm-blocked',
    kind: 'dm',
    status: 'accepted',
    members: [
      { user_id: 'alice', role: 'member' },
      { user_id: 'eve', role: 'member' },
    ],
  })
  sim.block('eve', 'alice')
  assert.throws(() => sim.rpcInitiateCall('alice', 'dm-blocked'), /unavailable/)

  sim.seedConversation({
    id: 'dm-timeout',
    kind: 'dm',
    status: 'accepted',
    members: [
      { user_id: 'alice', role: 'member' },
      { user_id: 'dan', role: 'member' },
    ],
  })
  const { call } = sim.rpcInitiateCall('alice', 'dm-timeout')
  sim.now += 46_000
  const lateAccept = sim.rpcAcceptCall('dan', call.id, 'dev-d')
  assert.equal(lateAccept.accepted, false)
  assert.equal(lateAccept.reason, 'no_answer')
  assert.equal(sim.calls.get(call.id)?.status, 'no_answer')
})
