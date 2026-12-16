import { supabase } from '../../../lib/supabase'
import { isTransientRpcError } from '../../truth-or-dare/api/tdApi'
import type {
  ImpClueTimeSec,
  ImpDiscussionTimeSec,
  ImpGameMode,
  ImpInvitableFriend,
  ImpInviteItem,
  ImpMySecret,
  ImpPublicLobbyItem,
  ImpRoomSnapshot,
  ImpRoomVisibility,
  ImpVoteTimeSec,
} from '../types'

async function withImpRetry<T>(fn: () => Promise<T>, retries = 1): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (retries > 0 && isTransientRpcError(err)) {
      return withImpRetry(fn, retries - 1)
    }
    throw err
  }
}

function unwrapRpc<T extends Record<string, unknown>>(data: unknown, fallbackError: string): T {
  const obj = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null
  if (!obj || typeof obj !== 'object') throw new Error(fallbackError)
  if (typeof obj.error === 'string' && obj.error.length > 0) throw new Error(obj.error)
  return obj as T
}

export function formatImpRpcError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? 'Something went wrong.')
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return 'Connection unstable — check your network and try again.'
  }
  return msg
}

async function callImpRpc<T extends Record<string, unknown>>(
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
  return transientRetry ? withImpRetry(run, 1) : run()
}

export async function impCreateRoom(input: {
  visibility: ImpRoomVisibility
  mode: ImpGameMode
  imposterCountSetting: number
  revealCategory: boolean
  finalGuessEnabled: boolean
  clueTimeSec: ImpClueTimeSec
  discussionTimeSec: ImpDiscussionTimeSec
  voteTimeSec: ImpVoteTimeSec
}): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_create_room', {
    p_visibility: input.visibility,
    p_mode: input.mode,
    p_imposter_count_setting: input.imposterCountSetting,
    p_reveal_category: input.revealCategory,
    p_final_guess_enabled: input.finalGuessEnabled,
    p_clue_time_sec: input.clueTimeSec,
    p_discussion_time_sec: input.discussionTimeSec,
    p_vote_time_sec: input.voteTimeSec,
  })
}

export async function impJoinRoom(input: { code?: string; roomId?: string }): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_join_room', {
    p_code: input.code ?? null,
    p_room_id: input.roomId ?? null,
  })
}

export async function impFindQuickMatch(mode: ImpGameMode = 'quick_match'): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_find_quick_match', { p_mode: mode }, true)
}

export async function impGetRoomSnapshot(roomId: string): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_get_room_snapshot', { p_room_id: roomId }, true)
}

export async function impGetMySecret(roomId: string): Promise<ImpMySecret> {
  return callImpRpc<ImpMySecret>('imp_get_my_secret', { p_room_id: roomId }, true)
}

export async function impListPublicLobbies(): Promise<ImpPublicLobbyItem[]> {
  const res = await callImpRpc<{ lobbies?: ImpPublicLobbyItem[] }>('imp_list_public_lobbies', {}, true)
  return Array.isArray(res.lobbies) ? res.lobbies : []
}

export async function impListInvitableFriends(roomId: string): Promise<ImpInvitableFriend[]> {
  const res = await callImpRpc<{ friends?: ImpInvitableFriend[] }>(
    'imp_list_invitable_friends',
    { p_room_id: roomId },
    true,
  )
  return Array.isArray(res.friends) ? res.friends : []
}

export async function impInviteFriends(roomId: string, friendIds: string[]): Promise<number> {
  const res = await callImpRpc<{ sent?: number }>('imp_invite_friends', {
    p_room_id: roomId,
    p_friend_ids: friendIds,
  })
  return typeof res.sent === 'number' ? res.sent : 0
}

export async function impListMyInvites(): Promise<ImpInviteItem[]> {
  const res = await callImpRpc<{ invites?: ImpInviteItem[] }>('imp_list_my_invites', {}, true)
  return Array.isArray(res.invites) ? res.invites : []
}

export async function impRespondInvite(inviteId: string, accept: boolean): Promise<ImpRoomSnapshot | null> {
  const res = await callImpRpc<Record<string, unknown>>('imp_respond_invite', {
    p_invite_id: inviteId,
    p_accept: accept,
  })
  return typeof res.id === 'string' ? (res as unknown as ImpRoomSnapshot) : null
}

export async function impSetReady(roomId: string, ready: boolean): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_set_ready', {
    p_room_id: roomId,
    p_ready: ready,
  })
}

export async function impUpdateSettings(
  roomId: string,
  patch: {
    mode: ImpGameMode
    visibility: ImpRoomVisibility
    imposterCountSetting: number
    revealCategory: boolean
    finalGuessEnabled: boolean
    clueTimeSec: ImpClueTimeSec
    discussionTimeSec: ImpDiscussionTimeSec
    voteTimeSec: ImpVoteTimeSec
  },
): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_update_settings', {
    p_room_id: roomId,
    p_mode: patch.mode,
    p_visibility: patch.visibility,
    p_imposter_count_setting: patch.imposterCountSetting,
    p_reveal_category: patch.revealCategory,
    p_final_guess_enabled: patch.finalGuessEnabled,
    p_clue_time_sec: patch.clueTimeSec,
    p_discussion_time_sec: patch.discussionTimeSec,
    p_vote_time_sec: patch.voteTimeSec,
  })
}

export async function impStartMatch(roomId: string): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_start_match', { p_room_id: roomId })
}

export async function impSubmitClue(roomId: string, clue: string): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_submit_clue', {
    p_room_id: roomId,
    p_clue: clue,
  })
}

export async function impSendChat(roomId: string, message: string): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_send_chat', {
    p_room_id: roomId,
    p_message: message,
  })
}

export async function impSubmitVote(roomId: string, targetUserId: string): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_submit_vote', {
    p_room_id: roomId,
    p_target_user_id: targetUserId,
  })
}

export async function impSubmitFinalGuess(roomId: string, wordGuess: string): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_submit_final_guess', {
    p_room_id: roomId,
    p_word_guess: wordGuess,
  })
}

export async function impTickRoom(roomId: string): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_tick_room', { p_room_id: roomId }, true)
}

export async function impClaimHost(roomId: string): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_claim_host', { p_room_id: roomId })
}

export async function impRematchRoom(roomId: string): Promise<ImpRoomSnapshot> {
  return callImpRpc<ImpRoomSnapshot>('imp_rematch_room', { p_room_id: roomId })
}

export async function impLeaveOrKick(roomId: string, targetUserId?: string): Promise<{ left?: boolean }> {
  return callImpRpc('imp_leave_or_kick', {
    p_room_id: roomId,
    p_target_user_id: targetUserId ?? null,
  })
}
