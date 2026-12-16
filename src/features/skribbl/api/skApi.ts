import { supabase } from '../../../lib/supabase'
import type {
  SkDifficulty,
  SkDrawTimeSec,
  SkInvitableFriend,
  SkInviteItem,
  SkPublicLobbyItem,
  SkRoomSnapshot,
  SkRoomVisibility,
} from '../types'
import { isTransientRpcError } from '../../truth-or-dare/api/tdApi'

async function withSkRetry<T>(fn: () => Promise<T>, retries = 1): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (retries > 0 && isTransientRpcError(err)) {
      return withSkRetry(fn, retries - 1)
    }
    throw err
  }
}

function unwrapRpc<T extends Record<string, unknown>>(data: unknown, fallbackError: string): T {
  const obj = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null
  if (!obj || typeof obj !== 'object') {
    throw new Error(fallbackError)
  }
  if (typeof obj.error === 'string' && obj.error.length > 0) {
    throw new Error(obj.error)
  }
  return obj as T
}

export function formatSkRpcError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? 'Something went wrong.')
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return 'Connection unstable — check your network and retry.'
  }
  return msg
}

async function callSkRpc<T extends Record<string, unknown>>(
  fn: string,
  params?: Record<string, unknown>,
  transientRetry = false,
): Promise<T> {
  if (!supabase) throw new Error('CAMPUS online connection unavailable.')
  const run = async () => {
    const { data, error } = await supabase!.rpc(fn, params ?? {})
    if (error) throw new Error(error.message || `Failed to call ${fn}`)
    return unwrapRpc<T>(data, `Invalid response from ${fn}`)
  }
  return transientRetry ? withSkRetry(run, 1) : run()
}

export { isTransientRpcError }

export async function skCreateRoom(input: {
  visibility: SkRoomVisibility
  roundCount: number
  drawTimeSec: SkDrawTimeSec
  difficulty: SkDifficulty
}): Promise<SkRoomSnapshot> {
  return callSkRpc<SkRoomSnapshot>('sk_create_room', {
    p_visibility: input.visibility,
    p_round_count: input.roundCount,
    p_draw_time_sec: input.drawTimeSec,
    p_difficulty: input.difficulty,
  })
}

export async function skJoinRoom(input: { code?: string; roomId?: string }): Promise<SkRoomSnapshot> {
  return callSkRpc<SkRoomSnapshot>('sk_join_room', {
    p_code: input.code ?? null,
    p_room_id: input.roomId ?? null,
  })
}

export async function skFindPublicRoom(): Promise<SkRoomSnapshot> {
  return callSkRpc<SkRoomSnapshot>('sk_find_public_room', {}, true)
}

export async function skGetRoomSnapshot(roomId: string): Promise<SkRoomSnapshot> {
  return callSkRpc<SkRoomSnapshot>('sk_get_room_snapshot', { p_room_id: roomId }, true)
}

export async function skListPublicLobbies(): Promise<SkPublicLobbyItem[]> {
  const res = await callSkRpc<{ lobbies?: SkPublicLobbyItem[] }>('sk_list_public_lobbies', {}, true)
  return Array.isArray(res.lobbies) ? res.lobbies : []
}

export async function skListFriendLobbies(): Promise<SkPublicLobbyItem[]> {
  const res = await callSkRpc<{ lobbies?: SkPublicLobbyItem[] }>('sk_list_friend_lobbies', {}, true)
  return Array.isArray(res.lobbies) ? res.lobbies : []
}

export async function skListInvitableFriends(roomId: string): Promise<SkInvitableFriend[]> {
  const res = await callSkRpc<{ friends?: SkInvitableFriend[] }>(
    'sk_list_invitable_friends',
    { p_room_id: roomId },
    true,
  )
  return Array.isArray(res.friends) ? res.friends : []
}

export async function skInviteFriends(roomId: string, friendIds: string[]): Promise<number> {
  const res = await callSkRpc<{ sent?: number }>('sk_invite_friends', {
    p_room_id: roomId,
    p_friend_ids: friendIds,
  })
  return typeof res.sent === 'number' ? res.sent : 0
}

export async function skListMyInvites(): Promise<SkInviteItem[]> {
  const res = await callSkRpc<{ invites?: SkInviteItem[] }>('sk_list_my_invites', {}, true)
  return Array.isArray(res.invites) ? res.invites : []
}

export async function skRespondInvite(inviteId: string, accept: boolean): Promise<SkRoomSnapshot | null> {
  const res = await callSkRpc<Record<string, unknown>>('sk_respond_invite', {
    p_invite_id: inviteId,
    p_accept: accept,
  })
  return typeof res.id === 'string' ? (res as unknown as SkRoomSnapshot) : null
}

export async function skSetReady(roomId: string, ready: boolean): Promise<SkRoomSnapshot> {
  return callSkRpc<SkRoomSnapshot>('sk_set_ready', {
    p_room_id: roomId,
    p_ready: ready,
  })
}

export async function skUpdateSettings(
  roomId: string,
  roundCount: number,
  drawTimeSec: SkDrawTimeSec,
  difficulty: SkDifficulty,
  visibility?: SkRoomVisibility,
): Promise<SkRoomSnapshot> {
  return callSkRpc<SkRoomSnapshot>('sk_update_settings', {
    p_room_id: roomId,
    p_round_count: roundCount,
    p_draw_time_sec: drawTimeSec,
    p_difficulty: difficulty,
    p_visibility: visibility ?? null,
  })
}

export async function skStartMatch(roomId: string): Promise<SkRoomSnapshot> {
  return callSkRpc<SkRoomSnapshot>('sk_start_match', { p_room_id: roomId })
}

export async function skGetMySecretWord(roomId: string): Promise<{
  secretWord: string | null
  roundNo?: number
  turnIndex?: number
}> {
  return callSkRpc<{ secretWord: string | null; roundNo?: number; turnIndex?: number }>(
    'sk_get_my_secret_word',
    { p_room_id: roomId },
    true,
  )
}

export async function skSubmitGuess(
  roomId: string,
  guess: string,
): Promise<{
  ok: boolean
  outcome: 'correct' | 'close' | 'miss'
  pointsAwarded?: number
  rank?: number
  hint?: string
  snapshot?: SkRoomSnapshot
}> {
  return callSkRpc('sk_submit_guess', { p_room_id: roomId, p_guess: guess })
}

export async function skTickRoom(roomId: string): Promise<SkRoomSnapshot> {
  return callSkRpc<SkRoomSnapshot>('sk_tick_room', { p_room_id: roomId }, true)
}

export async function skClaimHost(roomId: string): Promise<SkRoomSnapshot> {
  return callSkRpc<SkRoomSnapshot>('sk_claim_host', { p_room_id: roomId })
}

export async function skRematchRoom(roomId: string): Promise<SkRoomSnapshot> {
  return callSkRpc<SkRoomSnapshot>('sk_rematch_room', { p_room_id: roomId })
}

export async function skLeaveOrKick(roomId: string, targetUserId?: string): Promise<{ left?: boolean }> {
  return callSkRpc('sk_leave_or_kick', {
    p_room_id: roomId,
    p_target_user_id: targetUserId ?? null,
  })
}
