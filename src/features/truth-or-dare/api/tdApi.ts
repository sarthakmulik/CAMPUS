/**
 * Supabase RPC client & active-room persistence for Truth or Dare Online Multiplayer.
 * Every mutation executes server-authoritative Postgres SECURITY DEFINER RPCs;
 * only strictly idempotent reads & joins auto-retry transient network/40P01 errors.
 */
import { supabase } from '../../../lib/supabase'
import type { TdCategoryId, TdChoice, TdDifficulty } from '../types'
import type {
  TdFriendLobbyCard,
  TdInvitableFriend,
  TdInviteCard,
  TdInvitePreview,
  TdReportType,
  TdRoomSnapshot,
  TdRoomVisibility,
} from './tdOnlineTypes'

const ONLINE_ROOM_REF_KEY = 'campus:truth_or_dare:online_room_ref:v1'
const ONLINE_ROOM_TTL_MS = 12 * 60 * 60 * 1000

export type SavedOnlineRoomRef = {
  userId: string
  roomId: string
  savedAt: number
}

export function normalizeTdRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 7)
}

export function isValidTdRoomCode(code: string): boolean {
  return /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{7}$/.test(normalizeTdRoomCode(code))
}

export function readOnlineTdRoomRef(expectedUserId?: string | null): SavedOnlineRoomRef | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(ONLINE_ROOM_REF_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as SavedOnlineRoomRef
    if (!parsed?.roomId || !parsed?.userId) return null
    if (Date.now() - (parsed.savedAt ?? 0) > ONLINE_ROOM_TTL_MS) {
      window.localStorage.removeItem(ONLINE_ROOM_REF_KEY)
      return null
    }
    if (expectedUserId && parsed.userId !== expectedUserId) return null
    return parsed
  } catch {
    return null
  }
}

export function saveOnlineTdRoomRef(userId: string, roomId: string): void {
  if (typeof window === 'undefined' || !userId || !roomId) return
  try {
    const payload: SavedOnlineRoomRef = { userId, roomId, savedAt: Date.now() }
    window.localStorage.setItem(ONLINE_ROOM_REF_KEY, JSON.stringify(payload))
  } catch {
    /* ignore storage quota failures cleanly */
  }
}

export function clearOnlineTdRoomRef(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(ONLINE_ROOM_REF_KEY)
  } catch {
    /* ignore cleanly */
  }
}

export function formatTdRpcError(error: unknown): string {
  const errObj = error as { message?: string; code?: string } | null
  const raw = String(errObj?.message ?? error ?? 'Something went wrong.')
  if (/failed to fetch|networkerror|load failed|timeout|econn/i.test(raw)) {
    return 'Connection unstable — check your signal and try again.'
  }
  if (/jwt|not authenticated|permission denied|401/i.test(raw)) {
    return 'Session expired — please sign in again.'
  }
  return raw
}

export function isTransientRpcError(error: unknown): boolean {
  const errObj = error as { message?: string; code?: string; status?: number } | null
  const code = String(errObj?.code ?? '')
  if (code === '40001' || code === '40P01' || code === '57014') return true
  if (typeof errObj?.status === 'number' && errObj.status >= 500) return true
  const msg = String(errObj?.message ?? '')
  return /failed to fetch|networkerror|load failed|timeout|temporarily unavailable/i.test(msg)
}

async function withIdempotentRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let attempt = 0
  // Bounded exponential backoff (200ms -> 500ms) for safe idempotent RPCs only
  while (true) {
    try {
      return await fn()
    } catch (err) {
      if (attempt >= maxRetries || !isTransientRpcError(err)) {
        throw err
      }
      attempt += 1
      await new Promise(resolve => setTimeout(resolve, attempt === 1 ? 200 : 500))
    }
  }
}

type RpcEnvelope = {
  ok?: boolean
  error?: string
  room?: TdRoomSnapshot
  staleSeq?: boolean
  alreadyMember?: boolean
  declined?: boolean
  left?: boolean
  roomClosed?: boolean
  sent?: number
  alreadyReported?: boolean
  lobbies?: TdFriendLobbyCard[]
  invites?: TdInviteCard[]
  invite?: TdInvitePreview
  friends?: TdInvitableFriend[]
}

async function callTdRpc(
  fnName: string,
  params?: Record<string, unknown>,
  options?: { idempotent?: boolean },
): Promise<RpcEnvelope> {
  if (!supabase) throw new Error('CAMPUS is offline right now.')
  const client = supabase
  const invoke = async (): Promise<RpcEnvelope> => {
    const { data, error } = await client.rpc(fnName, params ?? {})
    if (error) {
      const wrapped = new Error(formatTdRpcError(error)) as Error & { code?: string }
      wrapped.code = (error as { code?: string }).code
      throw wrapped
    }
    const payload = (data ?? {}) as RpcEnvelope
    if (payload.error) {
      throw new Error(payload.error)
    }
    return payload
  }

  return options?.idempotent ? withIdempotentRetry(invoke) : invoke()
}

function requireRoom(env: RpcEnvelope, fallbackMsg: string): TdRoomSnapshot {
  if (!env.room) throw new Error(fallbackMsg)
  return env.room
}

export async function tdCreateRoom(params?: {
  visibility?: TdRoomVisibility
  maxPlayers?: number
  difficulty?: TdDifficulty
}): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_create_room', {
    p_visibility: params?.visibility ?? 'private',
    p_max_players: params?.maxPlayers ?? 12,
    p_difficulty: params?.difficulty ?? 'medium',
  })
  return requireRoom(res, 'Could not create Truth or Dare room.')
}

export async function tdJoinRoom(input: {
  code?: string
  roomId?: string
}): Promise<{ room: TdRoomSnapshot; alreadyMember: boolean }> {
  const res = await callTdRpc(
    'td_join_room',
    {
      p_code: input.code ? normalizeTdRoomCode(input.code) : null,
      p_room_id: input.roomId ?? null,
    },
    { idempotent: true },
  )
  return {
    room: requireRoom(res, 'Could not join room.'),
    alreadyMember: Boolean(res.alreadyMember),
  }
}

export async function tdGetRoomSnapshot(roomId: string): Promise<TdRoomSnapshot> {
  const res = await callTdRpc(
    'td_get_room_snapshot',
    { p_room_id: roomId },
    { idempotent: true },
  )
  return requireRoom(res, 'Could not load room snapshot.')
}

export async function tdListFriendLobbies(): Promise<TdFriendLobbyCard[]> {
  const res = await callTdRpc('td_list_friend_lobbies', undefined, { idempotent: true })
  return res.lobbies ?? []
}

export async function tdListMyInvites(): Promise<TdInviteCard[]> {
  const res = await callTdRpc('td_list_my_invites', undefined, { idempotent: true })
  return res.invites ?? []
}

export async function tdGetInviteDetail(inviteId: string): Promise<TdInvitePreview> {
  const res = await callTdRpc(
    'td_get_invite_detail',
    { p_invite_id: inviteId },
    { idempotent: true },
  )
  if (!res.invite) throw new Error('Invitation preview unavailable.')
  return res.invite
}

export async function tdRespondInvite(
  inviteId: string,
  accept: boolean,
): Promise<{ declined: boolean; room: TdRoomSnapshot | null }> {
  const res = await callTdRpc(
    'td_respond_invite',
    { p_invite_id: inviteId, p_accept: accept },
    { idempotent: accept },
  )
  return {
    declined: Boolean(res.declined),
    room: res.room ?? null,
  }
}

export async function tdRevokeInvite(inviteId: string): Promise<void> {
  await callTdRpc('td_revoke_invite', { p_invite_id: inviteId })
}

export async function tdInviteFriends(roomId: string, inviteeIds: string[]): Promise<number> {
  const res = await callTdRpc('td_invite_friends', {
    p_room_id: roomId,
    p_invitee_ids: inviteeIds.slice(0, 10),
  })
  return res.sent ?? 0
}

export async function tdListInvitableFriends(roomId: string): Promise<TdInvitableFriend[]> {
  const res = await callTdRpc(
    'td_list_invitable_friends',
    { p_room_id: roomId },
    { idempotent: true },
  )
  return res.friends ?? []
}

export async function tdTouchHeartbeat(roomId: string): Promise<void> {
  if (!supabase || !roomId) return
  try {
    await supabase.rpc('td_touch_heartbeat', { p_room_id: roomId })
  } catch {
    /* keep background heartbeat silent cleanly */
  }
}

export async function tdSetReady(roomId: string, isReady: boolean): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_set_ready', {
    p_room_id: roomId,
    p_is_ready: isReady,
  })
  return requireRoom(res, 'Could not update ready state.')
}

export async function tdUpdateSetup(params: {
  roomId: string
  categoryIds: TdCategoryId[]
  difficulty: TdDifficulty
  allowCustomPrompts: boolean
  turnTimeoutSec?: number
}): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_update_setup', {
    p_room_id: params.roomId,
    p_category_ids: params.categoryIds,
    p_difficulty: params.difficulty,
    p_allow_custom: params.allowCustomPrompts,
    p_turn_timeout_sec: params.turnTimeoutSec ?? 90,
  })
  return requireRoom(res, 'Could not update game setup.')
}

export async function tdStartMatch(
  roomId: string,
  firstSpinnerUserId?: string | null,
): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_start_match', {
    p_room_id: roomId,
    p_first_spinner_user_id: firstSpinnerUserId ?? null,
  })
  return requireRoom(res, 'Could not start match.')
}

export async function tdSpinBottle(
  roomId: string,
  expectedEventSeq: number,
): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_spin_bottle', {
    p_room_id: roomId,
    p_expected_event_seq: expectedEventSeq,
  })
  return requireRoom(res, 'Could not spin bottle.')
}

export async function tdChooseChallenge(
  roomId: string,
  choice: TdChoice,
  expectedRoundNo: number,
): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_choose_challenge', {
    p_room_id: roomId,
    p_choice: choice,
    p_expected_round_no: expectedRoundNo,
  })
  return requireRoom(res, 'Could not choose challenge.')
}

export async function tdResolveChallenge(
  roomId: string,
  outcome: 'completed' | 'skipped' | 'timeout_skipped',
  expectedRoundNo: number,
): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_resolve_challenge', {
    p_room_id: roomId,
    p_outcome: outcome,
    p_expected_round_no: expectedRoundNo,
  })
  return requireRoom(res, 'Could not resolve challenge.')
}

export async function tdAdvanceTurn(
  roomId: string,
  expectedRoundNo: number,
): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_advance_turn', {
    p_room_id: roomId,
    p_expected_round_no: expectedRoundNo,
  })
  return requireRoom(res, 'Could not advance turn.')
}

export async function tdHostSkipStalledTurn(
  roomId: string,
  expectedEventSeq: number,
): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_host_skip_stalled_turn', {
    p_room_id: roomId,
    p_expected_event_seq: expectedEventSeq,
  })
  return requireRoom(res, 'Could not skip stalled turn.')
}

export async function tdTransferHost(roomId: string, newHostUserId: string): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_transfer_host', {
    p_room_id: roomId,
    p_new_host_user_id: newHostUserId,
  })
  return requireRoom(res, 'Could not transfer host.')
}

export async function tdClaimHost(roomId: string): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_claim_host', { p_room_id: roomId })
  return requireRoom(res, 'Could not claim host control.')
}

export async function tdLeaveOrKick(
  roomId: string,
  targetUserId?: string | null,
): Promise<{ left: boolean; roomClosed: boolean; room: TdRoomSnapshot | null }> {
  const res = await callTdRpc('td_leave_or_kick', {
    p_room_id: roomId,
    p_target_user_id: targetUserId ?? null,
  })
  return {
    left: Boolean(res.left),
    roomClosed: Boolean(res.roomClosed),
    room: res.room ?? null,
  }
}

export async function tdEndGame(roomId: string): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_end_game', { p_room_id: roomId })
  return requireRoom(res, 'Could not end game.')
}

export async function tdSubmitCustomPrompt(params: {
  roomId: string
  categoryId: TdCategoryId
  type: TdChoice
  difficulty: TdDifficulty
  text: string
}): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_submit_custom_prompt', {
    p_room_id: params.roomId,
    p_category_id: params.categoryId,
    p_type: params.type,
    p_difficulty: params.difficulty,
    p_text: params.text,
  })
  return requireRoom(res, 'Could not submit custom question.')
}

export async function tdReviewCustomPrompt(
  roomId: string,
  promptId: string,
  decision: 'approved' | 'rejected',
): Promise<TdRoomSnapshot> {
  const res = await callTdRpc('td_review_custom_prompt', {
    p_room_id: roomId,
    p_prompt_id: promptId,
    p_decision: decision,
  })
  return requireRoom(res, 'Could not update prompt moderation decision.')
}

export async function tdReportContent(params: {
  roomId: string
  reportType: TdReportType
  reason: string
  customPromptId?: string | null
  reportedUserId?: string | null
}): Promise<{ alreadyReported: boolean }> {
  const res = await callTdRpc('td_report_content', {
    p_room_id: params.roomId,
    p_report_type: params.reportType,
    p_reason: params.reason,
    p_custom_prompt_id: params.customPromptId ?? null,
    p_reported_user_id: params.reportedUserId ?? null,
  })
  return { alreadyReported: Boolean(res.alreadyReported) }
}
